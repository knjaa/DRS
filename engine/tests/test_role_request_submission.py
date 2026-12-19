"""POST /api/role-requests (requestAuthor), the pending-request index and role_request:new."""

import logging
import re

import pytest
import sqlalchemy as sa
from flask_migrate import downgrade, upgrade
from sqlalchemy.exc import IntegrityError, OperationalError

from app.api import role_requests
from app.extensions import db
from app.models import Role, RoleRequestStatus
from app.services.schema import MIGRATIONS_DIR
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
    user_row_locked,
    wait_for_lock_waiters,
)

URL = "/api/role-requests"
EVENT = "role_request:new"
TIMESTAMP = re.compile(r"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z")
PENDING = RoleRequestStatus.PENDING


@pytest.fixture
def http(app):
    return app.test_client()


@pytest.fixture
def reader(app) -> int:
    return add_user(app)


def submit(app, user_id):
    return app.test_client().post(URL, headers=bearer(token_for(app, user_id)))


@pytest.fixture
def admin_socket(app):
    client = connect(app, token_for(app, add_user(app, Role.ADMIN)))
    client.get_received()  # system:hello
    yield client
    client.disconnect()


# --- success and access --------------------------------------------------------------------


def test_reader_creates_a_pending_request(app, reader):
    response = submit(app, reader)

    assert response.status_code == 201
    body = response.get_json()
    assert set(body) == {"id", "user_id", "status", "rejection_reason", "created_at", "decided_at"}
    assert isinstance(body["id"], int)
    assert body["id"] >= 1
    assert body["user_id"] == reader
    assert body["status"] == "pending"
    assert body["rejection_reason"] is None
    assert body["decided_at"] is None
    assert TIMESTAMP.fullmatch(body["created_at"])
    assert requests_of(app, reader) == [(PENDING, None)]


def test_request_body_is_ignored(app, reader):
    """The operation has no request body; a client cannot choose the user or the status."""
    other = add_user(app)
    response = app.test_client().post(
        URL,
        headers=bearer(token_for(app, reader)),
        json={"user_id": other, "status": "approved"},
    )
    assert response.status_code == 201
    assert response.get_json()["user_id"] == reader
    assert response.get_json()["status"] == "pending"
    assert requests_of(app, other) == []


def test_missing_or_invalid_token_is_401(http):
    assert_error(http.post(URL), 401, "unauthorized")
    assert_error(http.post(URL, headers=bearer("not-a-token")), 401, "unauthorized")


@pytest.mark.parametrize("role", [Role.AUTHOR, Role.ADMIN])
def test_only_readers_may_request(app, role):
    user = add_user(app, role)
    assert_error(submit(app, user), 403, "forbidden")
    assert requests_of(app, user) == []


def test_second_pending_request_is_409(app, reader, admin_socket):
    first = submit(app, reader)
    assert first.status_code == 201
    admin_socket.get_received()

    response = submit(app, reader)
    assert_error(response, 409, "conflict")
    assert response.get_json()["error"] == "A pending request already exists."
    assert requests_of(app, reader) == [(PENDING, None)]
    assert received(admin_socket, EVENT) == []  # no event for a refused duplicate


def test_rejected_request_allows_a_new_one(app, reader):
    add_request(app, reader, RoleRequestStatus.REJECTED, reason="Too short.")
    assert submit(app, reader).status_code == 201
    assert requests_of(app, reader) == [(RoleRequestStatus.REJECTED, "Too short."), (PENDING, None)]


def test_users_are_independent(app, reader):
    other = add_user(app)
    assert submit(app, reader).status_code == 201
    assert submit(app, other).status_code == 201
    assert requests_of(app, reader) == [(PENDING, None)]
    assert requests_of(app, other) == [(PENDING, None)]


def test_database_failure_is_503(app, reader, monkeypatch):
    def fail(*_args, **_kwargs):
        raise OperationalError("INSERT secret", {}, Exception("connection refused"))

    monkeypatch.setattr(db.session, "flush", fail)
    assert_error(submit(app, reader), 503, "service_unavailable")


# --- concurrency -----------------------------------------------------------------------------


def test_parallel_submissions_create_one_request(app, reader, admin_socket):
    """Two requests in separate PostgreSQL sessions: the row lock and the index allow one."""
    token = token_for(app, reader)
    results = in_parallel(
        2, lambda _i: app.test_client().post(URL, headers=bearer(token)).status_code
    )

    assert sorted(results) == [201, 409]
    assert requests_of(app, reader) == [(PENDING, None)]
    assert len(received(admin_socket, EVENT)) == 1


def test_submission_waiting_for_an_approval_sees_the_new_role(app, reader):
    """A submission queued behind a committed approval is refused instead of leaving a pending
    request for an author. The approval is simulated by a session that follows the same
    locking order (user row first)."""
    pending = add_request(app, reader)
    with user_row_locked(app, reader) as approval:
        finish = start(lambda: submit(app, reader))
        wait_for_lock_waiters(app, 1)  # the submission is blocked on the user's row
        approval.execute(
            sa.text(
                "UPDATE role_requests SET status = 'APPROVED', decided_at = now() WHERE id = :id"
            ),
            {"id": pending},
        )
        approval.execute(sa.text("UPDATE users SET role = 'AUTHOR' WHERE id = :id"), {"id": reader})
    response = finish()

    assert_error(response, 403, "forbidden")
    assert requests_of(app, reader) == [(RoleRequestStatus.APPROVED, None)]


# --- role_request:new ---------------------------------------------------------------------


def test_event_reaches_only_administrators(app, reader, admin_socket):
    reader_socket = connect(app, token_for(app, reader))
    author_socket = connect(app, token_for(app, add_user(app, Role.AUTHOR)))
    anonymous = connect(app)
    for client in (reader_socket, author_socket, anonymous):
        client.get_received()

    response = submit(app, reader)

    assert response.status_code == 201
    assert received(admin_socket, EVENT) == [[{"id": response.get_json()["id"]}]]
    for client in (reader_socket, author_socket, anonymous):
        assert received(client, EVENT) == []
        client.disconnect()


def test_no_event_when_the_commit_fails(app, reader, admin_socket, monkeypatch):
    def fail():
        raise OperationalError("COMMIT", {}, Exception("connection lost"))

    monkeypatch.setattr(db.session, "commit", fail)
    assert_error(submit(app, reader), 503, "service_unavailable")
    monkeypatch.undo()

    assert requests_of(app, reader) == []
    assert received(admin_socket, EVENT) == []


def test_failed_emit_after_commit_keeps_the_request(app, reader, monkeypatch, caplog):
    def broken(*_args, **_kwargs):
        raise ConnectionError("message queue down")

    monkeypatch.setattr(role_requests.socketio, "emit", broken)
    with caplog.at_level(logging.WARNING, logger="app.api.role_requests"):
        response = submit(app, reader)

    assert response.status_code == 201
    assert requests_of(app, reader) == [(PENDING, None)]
    assert f"for request {response.get_json()['id']} not emitted: ConnectionError" in caplog.text
    assert "@" not in caplog.text  # no e-mail address or other personal data


def test_unexpected_integrity_error_is_not_a_conflict(app, reader, monkeypatch):
    """Only the pending-request index maps to 409; any other violation is not hidden."""

    def fail():
        raise IntegrityError("INSERT", {}, Exception("other constraint"))

    monkeypatch.setattr(db.session, "flush", fail)
    assert_error(submit(app, reader), 503, "service_unavailable")


# --- migration ----------------------------------------------------------------------------


def pending_index(app) -> str | None:
    with app.app_context(), db.engine.connect() as connection:
        return connection.scalar(
            sa.text("SELECT indexdef FROM pg_indexes WHERE indexname = :name"),
            {"name": role_requests.PENDING_INDEX},
        )


def test_migration_adds_the_partial_unique_index(migration_app):
    with migration_app.app_context():
        upgrade(directory=str(MIGRATIONS_DIR))
    definition = pending_index(migration_app)
    assert definition is not None
    assert "UNIQUE INDEX" in definition
    assert "(user_id)" in definition
    assert "'PENDING'" in definition

    reader = add_user(migration_app)
    add_request(migration_app, reader, RoleRequestStatus.REJECTED)
    add_request(migration_app, reader, RoleRequestStatus.APPROVED)
    add_request(migration_app, reader)
    with pytest.raises(IntegrityError, match="uq_role_requests_user_pending"):
        add_request(migration_app, reader)

    with migration_app.app_context():
        downgrade(directory=str(MIGRATIONS_DIR), revision="9afd918dc71e")
    assert pending_index(migration_app) is None


def test_migration_refuses_existing_duplicates_without_deleting(migration_app, capfd):
    with migration_app.app_context():
        upgrade(directory=str(MIGRATIONS_DIR), revision="9afd918dc71e")
    reader = add_user(migration_app)
    add_request(migration_app, reader)
    add_request(migration_app, reader)

    # Flask-Migrate logs the RuntimeError (Alembic sends its log to stderr) and exits with 1.
    with migration_app.app_context(), pytest.raises(SystemExit) as stopped:
        upgrade(directory=str(MIGRATIONS_DIR))
    assert stopped.value.code == 1
    assert "1 user(s) have more than one pending role request" in capfd.readouterr().err

    with migration_app.app_context(), db.engine.connect() as connection:
        version = connection.scalar(sa.text("SELECT version_num FROM alembic_version"))
    assert version == "9afd918dc71e"
    assert requests_of(migration_app, reader) == [(PENDING, None), (PENDING, None)]
    assert pending_index(migration_app) is None
