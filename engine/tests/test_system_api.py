import fakeredis
import pytest
from rq import Queue

from app.api import system
from app.services.cache import SYSTEM_PING_LIMIT


@pytest.fixture
def queue(monkeypatch):
    q = Queue("default", connection=fakeredis.FakeRedis())
    monkeypatch.setattr(system, "get_queue", lambda: q)
    return q


def test_diagnostics_are_not_routed_when_disabled(make_app, queue):
    http = make_app(SYSTEM_DIAGNOSTICS_ENABLED=False).test_client()
    assert http.post("/api/system/ping", json={}).status_code == 404
    assert http.get("/api/system/jobs/abc").status_code == 404
    assert queue.count == 0


def test_ping_enqueues_a_bounded_job(app, queue):
    response = app.test_client().post("/api/system/ping", json={"sid": "Ab_9-xyz"})
    assert response.status_code == 202
    body = response.get_json()
    job = queue.fetch_job(body["job_id"])
    assert job.func_name == system.PING_JOB
    assert job.args == (body["nonce"], "Ab_9-xyz")
    assert job.ttl == 60


@pytest.mark.parametrize(
    "payload",
    [{"sid": "x" * 65}, {"sid": "bad sid"}, {"sid": 42}, {"sid": "<script>"}, ["sid"]],
)
def test_ping_rejects_malformed_input(app, queue, payload):
    assert app.test_client().post("/api/system/ping", json=payload).status_code == 400
    assert queue.count == 0


def test_ping_is_rate_limited_across_clients(app, queue):
    http = app.test_client()
    statuses = [http.post("/api/system/ping").status_code for _ in range(SYSTEM_PING_LIMIT + 2)]
    assert statuses[:SYSTEM_PING_LIMIT] == [202] * SYSTEM_PING_LIMIT
    assert statuses[SYSTEM_PING_LIMIT:] == [429, 429]
    assert queue.count == SYSTEM_PING_LIMIT


def test_ping_fails_closed_without_redis(make_app, queue, test_database_url):
    server = fakeredis.FakeServer()
    server.connected = False
    from app import create_app
    from app.config import load_config

    app = create_app(
        load_config({"APP_ENV": "testing", "TEST_DATABASE_URL": test_database_url}),
        redis_client=fakeredis.FakeRedis(server=server, decode_responses=True),
    )
    assert app.test_client().post("/api/system/ping").status_code == 503
    assert queue.count == 0


def test_job_status_reports_ping_jobs(app, queue):
    http = app.test_client()
    job_id = http.post("/api/system/ping").get_json()["job_id"]
    body = http.get(f"/api/system/jobs/{job_id}").get_json()
    assert body == {"job_id": job_id, "status": "queued", "result": None}


def test_job_status_never_reveals_other_jobs(app, queue):
    private = queue.enqueue("app.tasks.email.send_email", "a@b.c", "subject", "secret body")
    http = app.test_client()
    response = http.get(f"/api/system/jobs/{private.id}")
    assert response.status_code == 404
    assert b"secret" not in response.data
    assert http.get("/api/system/jobs/does-not-exist").status_code == 404
    assert http.get("/api/system/jobs/" + "x" * 80).status_code == 404
