"""E-mail task: SMTP default, Brevo REST backend (network mocked) and RQ retry behaviour."""

import inspect
import logging

import fakeredis
import pytest
import requests
from rq import Queue, Retry, SimpleWorker
from rq.job import JobStatus
from rq.registry import FailedJobRegistry, ScheduledJobRegistry

import worker
from app.services import jobs
from app.tasks import email
from app.tasks.email import (
    PermanentEmailError,
    RetryableEmailError,
    UncertainEmailError,
    send_email,
)

API_KEY = "xkeysib-test-0123456789abcdef0123456789abcdef"
BREVO = {
    "EMAIL_BACKEND": "brevo",
    "BREVO_API_KEY": API_KEY,
    "BREVO_SENDER_EMAIL": "noreply@drs-demo.test",
    "BREVO_SENDER_NAME": "DRS demo",
}
TO, SUBJECT, BODY = "angler@drs-demo.test", "Private subject 7f3a", "Private body 9c1e"


class FakeResponse:
    def __init__(self, status_code, body=None):
        self.status_code = status_code
        self._body = body

    def json(self):
        if self._body is None:
            raise ValueError("not json")
        return self._body


@pytest.fixture
def brevo(monkeypatch):
    """Records Brevo requests; the test appends a response or an exception per call."""
    calls, responses = [], []

    def fake_post(url, json=None, headers=None, timeout=None, allow_redirects=True):
        calls.append(
            {
                "url": url,
                "json": json,
                "headers": headers,
                "timeout": timeout,
                "allow_redirects": allow_redirects,
            }
        )
        result = responses.pop(0) if responses else FakeResponse(201, {"messageId": "<m@x>"})
        if isinstance(result, Exception):
            raise result
        return result

    monkeypatch.setattr(email.requests, "post", fake_post)
    return calls, responses


@pytest.fixture
def brevo_app(make_app):
    return make_app(**BREVO)


def test_public_signature_is_unchanged():
    assert list(inspect.signature(send_email).parameters) == ["to", "subject", "body"]


def test_smtp_remains_the_default(app, brevo, monkeypatch):
    sent = []

    class FakeSMTP:
        def __init__(self, host, port, timeout):
            sent.append((host, port, timeout))

        def __enter__(self):
            return self

        def __exit__(self, *exc):
            return False

        def send_message(self, msg):
            sent.append((msg["To"], msg["Subject"], msg.get_content().strip()))

    monkeypatch.setattr(email.smtplib, "SMTP", FakeSMTP)
    with app.app_context():
        send_email(TO, SUBJECT, BODY)
    assert sent == [("localhost", 1025, 10), (TO, SUBJECT, BODY)]
    assert brevo[0] == []  # no HTTP call


def test_brevo_request(brevo_app, brevo, caplog):
    calls, _ = brevo
    caplog.set_level(logging.DEBUG)
    with brevo_app.app_context():
        send_email(TO, SUBJECT, BODY)
    (call,) = calls
    assert call["url"] == "https://api.brevo.com/v3/smtp/email"
    assert call["timeout"] == email.BREVO_TIMEOUT
    assert call["allow_redirects"] is False
    assert call["headers"]["api-key"] == API_KEY
    assert call["json"] == {
        "sender": {"email": "noreply@drs-demo.test", "name": "DRS demo"},
        "to": [{"email": TO}],
        "subject": SUBJECT,
        "textContent": BODY,
    }
    for secret in (API_KEY, SUBJECT, BODY, TO):
        assert secret not in caplog.text


@pytest.mark.parametrize(
    "failure",
    [
        requests.Timeout(),
        requests.ConnectionError(),
        FakeResponse(408),
        FakeResponse(429, {"code": "too_many_requests"}),
        FakeResponse(500, None),
        FakeResponse(503, {"code": "service_unavailable"}),
    ],
)
def test_temporary_brevo_failures_are_retryable(brevo_app, brevo, failure):
    brevo[1].append(failure)
    with brevo_app.app_context(), pytest.raises(RetryableEmailError) as info:
        send_email(TO, SUBJECT, BODY)
    for secret in (API_KEY, SUBJECT, BODY, TO):
        assert secret not in str(info.value)


@pytest.mark.parametrize(
    ("status", "code"),
    [(400, "invalid_parameter"), (401, "unauthorized"), (402, "not_enough_credits"), (403, None)],
)
def test_client_errors_are_permanent(brevo_app, brevo, status, code):
    brevo[1].append(FakeResponse(status, {"code": code, "message": f"{TO} {API_KEY}"}))
    with brevo_app.app_context(), pytest.raises(PermanentEmailError) as info:
        send_email(TO, SUBJECT, BODY)
    assert f"HTTP {status}" in str(info.value)
    for secret in (API_KEY, SUBJECT, BODY, TO):
        assert secret not in str(info.value)


@pytest.mark.parametrize("to", ["", "not-an-address", None, "a@b c"])
def test_invalid_recipient_is_permanent_without_network(brevo_app, brevo, to):
    with brevo_app.app_context(), pytest.raises(PermanentEmailError):
        send_email(to, SUBJECT, BODY)
    assert brevo[0] == []


# --- RQ compatibility: enqueue by dotted path, run in a worker, honour Retry --------------------


@pytest.fixture
def rq_queue():
    # RQ needs a bytes (non-decoding) connection, as in services/jobs.py.
    return Queue("default", connection=fakeredis.FakeRedis())


def run_job(app, queue, retry):
    job = queue.enqueue("app.tasks.email.send_email", TO, SUBJECT, BODY, retry=retry)
    with app.app_context():
        SimpleWorker([queue], connection=queue.connection).work(burst=True)
    job.refresh()
    return job


def test_rq_runs_the_job_and_keeps_credentials_out_of_redis(brevo_app, brevo, rq_queue):
    job = run_job(brevo_app, rq_queue, Retry(max=3, interval=[10, 30, 60]))
    assert job.get_status() == JobStatus.FINISHED
    assert len(brevo[0]) == 1
    assert job.args == (TO, SUBJECT, BODY)
    # The job hash holds the pickled call (data) and any result or exception text.
    stored = b"".join(rq_queue.connection.hgetall(job.key).values())
    assert b"Private body" in stored  # sanity check: we are looking at the payload
    assert API_KEY.encode() not in stored


def test_rq_retries_temporary_failures(brevo_app, brevo, rq_queue):
    brevo[1].append(FakeResponse(503))
    job = run_job(brevo_app, rq_queue, Retry(max=3, interval=[10, 30, 60]))
    assert job.get_status() == JobStatus.SCHEDULED
    assert job.retries_left == 2
    assert job.id in ScheduledJobRegistry(queue=rq_queue)


def test_rq_does_not_retry_permanent_failures(brevo_app, brevo, rq_queue):
    brevo[1].append(FakeResponse(401, {"code": "unauthorized"}))
    job = run_job(brevo_app, rq_queue, Retry(max=3, interval=[10, 30, 60]))
    assert job.get_status() == JobStatus.FAILED
    assert job.id in FailedJobRegistry(queue=rq_queue)
    assert job.id not in ScheduledJobRegistry(queue=rq_queue)
    assert len(brevo[0]) == 1


@pytest.mark.parametrize("status", [301, 302, 303, 307, 308])
def test_redirect_is_rejected(brevo_app, brevo, status):
    brevo[1].append(FakeResponse(status))
    with brevo_app.app_context(), pytest.raises(PermanentEmailError, match=f"HTTP {status}"):
        send_email(TO, SUBJECT, BODY)
    assert len(brevo[0]) == 1
    assert brevo[0][0]["allow_redirects"] is False


@pytest.mark.parametrize(
    ("status", "payload"),
    [
        (200, {"messageId": "<m@x>"}),
        (204, None),
        (201, None),
        (201, []),
        (201, {"messageIds": ["<m@x>"]}),
        (201, {"messageId": 123}),
        (201, {"messageId": ""}),
        (201, {"messageId": " "}),
        (201, {"messageId": "broken\nid"}),
    ],
)
def test_ambiguous_response(brevo_app, brevo, status, payload):
    brevo[1].append(FakeResponse(status, payload))
    with brevo_app.app_context(), pytest.raises(UncertainEmailError, match="unconfirmed"):
        send_email(TO, SUBJECT, BODY)


@pytest.fixture
def email_worker(monkeypatch, rq_queue):
    # Use the real worker configuration and RQ handlers in process with the fake Redis.
    monkeypatch.setattr(jobs, "get_queue", lambda: rq_queue)
    monkeypatch.setattr(worker, "Worker", SimpleWorker)
    instance = worker.build_worker(rq_queue.connection)
    try:
        yield instance
    finally:
        instance.log.removeFilter(worker._redact_email_arguments)


@pytest.mark.parametrize(
    ("response", "expected", "marker"),
    [
        (FakeResponse(201, {"messageId": "<private@x>"}), JobStatus.FINISHED, "Job OK"),
        (FakeResponse(201, {"messageId": None}), JobStatus.FAILED, "UncertainEmailError"),
        (
            FakeResponse(401, {"code": API_KEY, "message": BODY}),
            JobStatus.FAILED,
            "authentication failed",
        ),
        (FakeResponse(429, {"code": [TO, SUBJECT]}), JobStatus.SCHEDULED, "rate limited"),
        (requests.ConnectionError(API_KEY), JobStatus.SCHEDULED, "Brevo request failed"),
    ],
)
def test_worker_email_privacy_and_policy(
    brevo_app, brevo, email_worker, rq_queue, caplog, response, expected, marker
):
    brevo[1].append(response)
    caplog.set_level(logging.INFO)
    with brevo_app.app_context():
        job = jobs.enqueue_email(TO, SUBJECT, BODY)
        assert job.description == "Email notification"
        assert job.args == (TO, SUBJECT, BODY)
        assert job.timeout == 60
        assert (job.ttl, job.result_ttl, job.failure_ttl) == (900, 300, 900)
        assert 0 < rq_queue.connection.ttl(job.key) <= 900
        assert job.retries_left == 3
        assert job.retry_intervals == [10, 30, 60]
        email_worker.work(burst=True)
    job.refresh()
    assert len(brevo[0]) == 1
    assert job.get_status() == expected
    if expected == JobStatus.SCHEDULED:
        assert job.retries_left == 2
        assert job.id in ScheduledJobRegistry(queue=rq_queue)
        assert 0 < rq_queue.connection.ttl(job.key) <= 900
    else:
        assert job.id not in ScheduledJobRegistry(queue=rq_queue)
        ttl = 300 if expected == JobStatus.FINISHED else 900
        assert 0 < rq_queue.connection.ttl(job.key) <= ttl
    records = [r for r in caplog.records if r.name == "rq.worker"]
    assert any(job.id in r.getMessage() for r in records)
    assert any(marker in r.getMessage() for r in records)
    if expected != JobStatus.FINISHED:
        assert any(getattr(r, "func", None) == jobs.EMAIL_TASK for r in records)
    if expected == JobStatus.FAILED:
        assert job.id in FailedJobRegistry(queue=rq_queue)
        assert job.retries_left == 0
        failure = job.latest_result().exc_string
        assert marker in failure
        assert all(secret not in failure for secret in (TO, SUBJECT, BODY, API_KEY))
    for secret in (TO, SUBJECT, BODY, API_KEY, "<private@x>"):
        assert secret not in caplog.text
        assert all(secret not in repr(vars(r)) for r in records)


def test_legacy_success_omits_unsafe_description(brevo_app, brevo, email_worker, rq_queue, caplog):
    caplog.set_level(logging.INFO)
    with brevo_app.app_context():
        job = rq_queue.enqueue(jobs.EMAIL_TASK, TO, SUBJECT, BODY)
        assert TO in job.description
        email_worker.work(burst=True)
    assert len(brevo[0]) == 1
    assert job.get_status(refresh=True) == JobStatus.FINISHED
    assert job.id in caplog.text
    for secret in (TO, SUBJECT, BODY):
        assert secret not in caplog.text


def test_e2e_disables_retries(brevo_app, brevo, email_worker, rq_queue):
    brevo[1].append(FakeResponse(503))
    with brevo_app.app_context():
        job = jobs.enqueue_email(TO, SUBJECT, BODY, retries=False)
        email_worker.work(burst=True)
    assert job.get_status(refresh=True) == JobStatus.FAILED
    assert job.id not in ScheduledJobRegistry(queue=rq_queue)
    assert len(brevo[0]) == 1


def test_legacy_smtp_failure_logs(app, email_worker, rq_queue, monkeypatch, caplog):
    def refused(*args, **kwargs):
        raise email.smtplib.SMTPRecipientsRefused({TO: (550, BODY)})

    monkeypatch.setattr(email.smtplib, "SMTP", refused)
    caplog.set_level(logging.INFO)
    with app.app_context():
        job = rq_queue.enqueue(jobs.EMAIL_TASK, TO, SUBJECT, BODY)
        email_worker.work(burst=True)
    assert job.get_status(refresh=True) == JobStatus.FAILED
    assert "SMTP send failed" in caplog.text
    for secret in (TO, SUBJECT, BODY):
        assert secret not in caplog.text
