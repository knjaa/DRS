"""PATCH /api/role-requests/{request_id} (decideRoleRequest): decision, role, e-mail, sockets."""

import logging
import re
from datetime import UTC, datetime, timedelta

import fakeredis
import pytest
import redis
import sqlalchemy as sa
from rq import Queue
from sqlalchemy.exc import OperationalError

from app.api import role_requests
from app.extensions import db
from app.models import Role, RoleRequest, RoleRequestStatus
from app.realtime import disconnect_user_sockets
from app.services import jobs
from tests.role_requests_support import (
    add_request,
    add_user,
    assert_error,
    bearer,
    connect,
    in_parallel,
    received,
    requests_of,
    start,
    token_for,
    user_email,
    user_role,
    user_row_locked,
    wait_for_lock_waiters,
)

TIMESTAMP = re.compile(r"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z")
PENDING = RoleRequestStatus.PENDING
APPROVED = RoleRequestStatus.APPROVED
REJECTED = RoleRequestStatus.REJECTED
APPROVE = {"status": "approved"}
REJECT = {"status": "rejected", "rejection_reason": "Missing supporting details"}


def url(request_id) -> str:
    return f"/api/role-requests/{request_id}"


@pytest.fixture
def admin(app) -> int:
    return add_user(app, Role.ADMIN)


@pytest.fixture
def reader(app) -> int:
    return add_user(app)


@pytest.fixture
def pending(app, reader) -> int:
    return add_request(app, reader)


@pytest.fixture
def effects(monkeypatch):
    """Record the side effects instead of queuing jobs or touching sockets."""
    calls = {"emails": [], "disconnects": []}
    monkeypatch.setattr(role_requests, "enqueue_email", lambda *a: calls["emails"].append(a))
    monkeypatch.setattr(
        role_requests, "disconnect_user_sockets", lambda uid: calls["disconnects"].append(uid)
    )
    return calls


def decide(app, admin_id, request_id, body=None, **kwargs):
    client = app.test_client()
    headers = bearer(token_for(app, admin_id))
    if body is not None:
        kwargs["json"] = body
    return client.patch(url(request_id), headers=headers, **kwargs)


def request_row(app, request_id) -> RoleRequest:
    with app.app_context():
        row = db.session.get(RoleRequest, request_id)
        db.session.expunge(row)
        return row


# --- outcomes -----------------------------------------------------------------------------


def test_approval_grants_author_and_queues_email(app, admin, reader, pending, effects):
    response = decide(app, admin, pending, APPROVE)

    assert response.status_code == 200
    body = response.get_json()
    assert set(body) == {"id", "user_id", "status", "rejection_reason", "created_at", "decided_at"}
    assert body["id"] == pending
    assert body["user_id"] == reader
    assert body["status"] == "approved"
    assert body["rejection_reason"] is None
    assert TIMESTAMP.fullmatch(body["created_at"])
    assert TIMESTAMP.fullmatch(body["decided_at"])
    assert body["decided_at"] >= body["created_at"]

    assert user_role(app, reader) is Role.AUTHOR
    row = request_row(app, pending)
    assert row.status is APPROVED
    assert row.decided_at.utcoffset() == timedelta(0)
    assert effects["disconnects"] == [reader]
    [(to, subject, text)] = effects["emails"]
    assert to == user_email(app, reader)  # the address comes from the database
    assert subject == "Your author request was approved"
    assert f"request #{pending}" in text
    assert "approved" in text


def test_rejection_keeps_the_role_and_stores_the_reason(app, admin, reader, pending, effects):
    response = decide(
        app, admin, pending, {"status": "rejected", "rejection_reason": "  Add your experience. "}
    )

    assert response.status_code == 200
    body = response.get_json()
    assert body["status"] == "rejected"
    assert body["rejection_reason"] == "Add your experience."  # stored without padding
    assert TIMESTAMP.fullmatch(body["decided_at"])
    assert user_role(app, reader) is Role.READER
    assert requests_of(app, reader) == [(REJECTED, "Add your experience.")]
    assert effects["disconnects"] == []  # the role did not change
    [(to, subject, text)] = effects["emails"]
    assert to == user_email(app, reader)
    assert subject == "Your author request was rejected"
    assert "Reason: Add your experience." in text


def test_reason_may_span_lines(app, admin, reader, pending, effects):
    reason = "Missing details:\n- experience\n- region"
    response = decide(app, admin, pending, {"status": "rejected", "rejection_reason": reason})
    assert response.get_json()["rejection_reason"] == reason
    assert requests_of(app, reader) == [(REJECTED, reason)]


def test_approval_never_lowers_an_admin(app, admin, effects):
    other_admin = add_user(app, Role.ADMIN)
    request_id = add_request(app, other_admin)
    assert decide(app, admin, request_id, APPROVE).status_code == 200
    assert user_role(app, other_admin) is Role.ADMIN
    assert effects["disconnects"] == []
    assert len(effects["emails"]) == 1


def test_decided_at_is_never_before_created_at(app, admin, reader, effects):
    future = datetime.now(UTC) + timedelta(minutes=5)  # another Engine's clock ahead of ours
    request_id = add_request(app, reader, created_at=future)
    body = decide(app, admin, request_id, APPROVE).get_json()
    assert body["decided_at"] == body["created_at"]


# --- access and lookup ----------------------------------------------------------------------


def test_missing_token_is_401(app, pending, effects):
    response = app.test_client().patch(url(pending), json=APPROVE)
    assert_error(response, 401, "unauthorized")
    assert effects["emails"] == []


@pytest.mark.parametrize("role", [Role.READER, Role.AUTHOR])
def test_only_admins_decide(app, reader, pending, role, effects):
    caller = reader if role is Role.READER else add_user(app, role)
    assert_error(decide(app, caller, pending, APPROVE), 403, "forbidden")
    assert requests_of(app, reader) == [(PENDING, None)]
    assert effects["emails"] == []


@pytest.mark.parametrize("request_id", [9999, 0, 2147483648, 99999999999999999999])
def test_unknown_request_is_404(app, admin, pending, request_id, effects):
    assert_error(decide(app, admin, request_id, APPROVE), 404, "not_found")
    assert effects["emails"] == []


@pytest.mark.parametrize("status", [APPROVED, REJECTED])
@pytest.mark.parametrize("body", [APPROVE, REJECT])
def test_decided_request_is_409(app, admin, reader, status, body, effects):
    request_id = add_request(app, reader, status)
    before = requests_of(app, reader)

    response = decide(app, admin, request_id, body)

    assert_error(response, 409, "conflict")
    assert response.get_json()["error"] == "The request was already decided."
    assert requests_of(app, reader) == before
    assert user_role(app, reader) is Role.READER
    assert effects == {"emails": [], "disconnects": []}


# --- request body ---------------------------------------------------------------------------


@pytest.mark.parametrize(
    ("body", "fields"),
    [
        ({}, {"status"}),
        ({"rejection_reason": "x"}, {"status"}),
        ({"status": "pending"}, {"status"}),
        ({"status": "APPROVED"}, {"status"}),
        ({"status": None}, {"status"}),
        ({"status": ["approved"]}, {"status"}),
        ({"status": "rejected"}, {"rejection_reason"}),
        ({"status": "rejected", "rejection_reason": None}, {"rejection_reason"}),
        ({"status": "rejected", "rejection_reason": ""}, {"rejection_reason"}),
        ({"status": "rejected", "rejection_reason": " \n\t "}, {"rejection_reason"}),
        ({"status": "rejected", "rejection_reason": 7}, {"rejection_reason"}),
        ({"status": "rejected", "rejection_reason": "a\x00b"}, {"rejection_reason"}),
        ({"status": "approved", "rejection_reason": "Fine"}, {"rejection_reason"}),
        ({"status": "approved", "rejection_reason": None}, {"rejection_reason"}),
        ({"status": "approved", "user_id": 1}, {"user_id"}),
        ({"status": "approved", "role": "admin"}, {"role"}),
        ([], {"body"}),
        ("approved", {"body"}),
    ],
)
def test_invalid_decision_is_422(app, admin, reader, pending, body, fields, effects):
    assert_error(decide(app, admin, pending, body), 422, "validation_error", fields)
    assert requests_of(app, reader) == [(PENDING, None)]  # still pending
    assert user_role(app, reader) is Role.READER
    assert effects == {"emails": [], "disconnects": []}


@pytest.mark.parametrize(
    ("body", "message"),
    [
        ({"status": "rejected"}, "Required when rejecting."),
        ({"status": "rejected", "rejection_reason": None}, "Must be a string."),
        ({"status": "rejected", "rejection_reason": ""}, "Must not be blank."),
        ({"status": "rejected", "rejection_reason": "   "}, "Must not be blank."),
        ({"status": "approved", "rejection_reason": None}, "Must be a string."),
        ({"status": "approved", "rejection_reason": "Fine"}, "Not allowed when approving."),
    ],
)
def test_omitted_null_and_blank_reasons_are_told_apart(app, admin, pending, body, message):
    response = decide(app, admin, pending, body)
    assert_error(response, 422, "validation_error", {"rejection_reason"})
    assert response.get_json()["details"]["rejection_reason"] == [message]


def test_malformed_json_is_400(app, admin, pending, effects):
    response = decide(app, admin, pending, data="{", content_type="application/json")
    assert_error(response, 400, "bad_request")


def test_oversized_json_is_400(app, admin, pending, effects):
    reason = "x" * (64 * 1024)
    assert_error(
        decide(app, admin, pending, {"status": "rejected", "rejection_reason": reason}),
        400,
        "bad_request",
    )


@pytest.mark.parametrize(
    "kwargs",
    [
        {"data": "status=approved", "content_type": "application/x-www-form-urlencoded"},
        {"data": '{"status": "approved"}', "content_type": "text/plain"},
        {},
    ],
)
def test_other_media_types_are_415(app, admin, reader, pending, kwargs, effects):
    assert_error(decide(app, admin, pending, **kwargs), 415, "unsupported_media_type")
    assert requests_of(app, reader) == [(PENDING, None)]


def test_body_is_validated_before_the_lookup(app, admin, effects):
    response = decide(app, admin, 9999, {"status": "rejected"})
    assert_error(response, 422, "validation_error", {"rejection_reason"})


# --- transactions and side effects ----------------------------------------------------------


def test_failed_commit_changes_nothing(app, admin, reader, pending, effects, monkeypatch):
    def fail():
        raise OperationalError("COMMIT", {}, Exception("connection lost"))

    monkeypatch.setattr(db.session, "commit", fail)
    assert_error(decide(app, admin, pending, APPROVE), 503, "service_unavailable")
    monkeypatch.undo()

    assert requests_of(app, reader) == [(PENDING, None)]
    assert user_role(app, reader) is Role.READER
    assert effects == {"emails": [], "disconnects": []}


def test_queue_failure_after_commit_keeps_the_decision(
    app, admin, reader, pending, monkeypatch, caplog
):
    disconnected = []

    def queue_down(*_args):
        raise redis.ConnectionError("queue unavailable")

    monkeypatch.setattr(role_requests, "enqueue_email", queue_down)
    monkeypatch.setattr(role_requests, "disconnect_user_sockets", disconnected.append)
    with caplog.at_level(logging.WARNING, logger="app.api.role_requests"):
        response = decide(app, admin, pending, APPROVE)

    assert response.status_code == 200
    assert response.get_json()["status"] == "approved"
    assert user_role(app, reader) is Role.AUTHOR
    assert disconnected == [reader]  # attempted independently of the failed enqueue
    assert f"Decision e-mail for request {pending} not queued: ConnectionError" in caplog.text
    assert user_email(app, reader) not in caplog.text


def test_disconnect_failure_after_commit_still_queues_email(
    app, admin, reader, pending, monkeypatch, caplog
):
    emails = []

    def redis_down(_user_id):
        raise redis.ConnectionError("redis unavailable")

    monkeypatch.setattr(role_requests, "enqueue_email", lambda *a: emails.append(a))
    monkeypatch.setattr(role_requests, "disconnect_user_sockets", redis_down)
    with caplog.at_level(logging.WARNING, logger="app.api.role_requests"):
        response = decide(app, admin, pending, APPROVE)

    assert response.status_code == 200
    assert user_role(app, reader) is Role.AUTHOR
    assert len(emails) == 1
    assert f"Sockets not disconnected after decision on request {pending}" in caplog.text


def test_email_job_reaches_the_rq_queue(app, admin, reader, monkeypatch):
    """The real enqueue_email: one job for the worker's send_email, with retries."""
    queue = Queue("default", connection=fakeredis.FakeRedis())
    monkeypatch.setattr(jobs, "get_queue", lambda: queue)
    monkeypatch.setattr(role_requests, "disconnect_user_sockets", lambda _uid: 0)
    request_id = add_request(app, reader)

    assert decide(app, admin, request_id, REJECT).status_code == 200

    [job] = queue.get_jobs()
    assert job.func_name == "app.tasks.email.send_email"
    to, subject, text = job.args
    assert to == user_email(app, reader)
    assert subject == "Your author request was rejected"
    assert "Reason: Missing supporting details" in text
    assert job.retries_left == 3


def test_opposite_decisions_in_parallel(app, admin, reader, pending, effects):
    """Two administrators in separate PostgreSQL sessions: one wins, the other gets 409."""
    second_admin = add_user(app, Role.ADMIN)
    callers = [(admin, APPROVE), (second_admin, REJECT)]
    statuses = in_parallel(
        2, lambda i: decide(app, callers[i][0], pending, callers[i][1]).status_code
    )
    assert sorted(statuses) == [200, 409]
    winner = callers[statuses.index(200)][1]["status"]

    [(state, _reason)] = requests_of(app, reader)
    assert state.value == winner
    assert len(effects["emails"]) == 1
    if winner == "approved":
        assert user_role(app, reader) is Role.AUTHOR
        assert effects["disconnects"] == [reader]
    else:
        assert user_role(app, reader) is Role.READER
        assert effects["disconnects"] == []


def test_queued_opposite_decisions_run_one_after_the_other(app, admin, reader, pending, effects):
    """Deterministic version of the race: both decisions wait behind the applicant's row lock,
    in a known order. The first one decides; the second then finds the request decided."""
    second_admin = add_user(app, Role.ADMIN)
    with user_row_locked(app, reader):
        first = start(lambda: decide(app, admin, pending, REJECT))
        wait_for_lock_waiters(app, 1)
        second = start(lambda: decide(app, second_admin, pending, APPROVE))
        wait_for_lock_waiters(app, 2)
    assert first().status_code == 200
    assert_error(second(), 409, "conflict")
    assert requests_of(app, reader) == [(REJECTED, REJECT["rejection_reason"])]
    assert user_role(app, reader) is Role.READER  # the losing approval changed nothing
    assert len(effects["emails"]) == 1
    assert effects["disconnects"] == []


def test_decision_waits_for_the_user_lock(app, admin, reader, pending, effects):
    """A decision queued behind a concurrent account deletion finds no request: 404."""
    with user_row_locked(app, reader) as deletion:
        finish = start(lambda: decide(app, admin, pending, APPROVE))
        wait_for_lock_waiters(app, 1)  # the decision is blocked on the applicant's row
        deletion.execute(sa.text("DELETE FROM users WHERE id = :id"), {"id": reader})
    assert_error(finish(), 404, "not_found")
    assert effects == {"emails": [], "disconnects": []}


# --- re-authorisation -----------------------------------------------------------------------


def test_approval_reconnects_the_applicant_with_the_new_role(
    app, admin, reader, pending, effects, monkeypatch
):
    """Real disconnect: the client reconnects with the same token and reloads its profile."""
    monkeypatch.setattr(role_requests, "disconnect_user_sockets", disconnect_user_sockets)
    token = token_for(app, reader)
    socket = connect(app, token)
    assert received(socket, "system:hello")[0][0]["authenticated"] is True

    assert decide(app, admin, pending, APPROVE).status_code == 200
    assert not socket.is_connected()  # the Engine closed it after the commit

    # What socket.js does after "io server disconnect": connect again with the same token.
    reconnected = connect(app, token)
    assert received(reconnected, "system:hello")[0][0]["authenticated"] is True
    # On that system:hello AuthContext reloads the profile, again with the same token.
    profile = app.test_client().get("/api/users/me", headers=bearer(token))
    assert profile.status_code == 200
    assert profile.get_json()["role"] == "author"
    reconnected.disconnect()
