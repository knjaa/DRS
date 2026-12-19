"""Helpers shared by the author role request tests (submission, queries and decisions).

Rows are written directly so that every test file stands on its own. Concurrency helpers use
separate PostgreSQL sessions and wait for observable lock states instead of fixed delays.
"""

import threading
import time
import uuid
from collections.abc import Callable, Iterator
from contextlib import contextmanager
from datetime import UTC, datetime, timedelta

import sqlalchemy as sa
from flask_jwt_extended import create_access_token

from app.extensions import db, socketio
from app.models import Gender, Role, RoleRequest, RoleRequestStatus, User


def add_user(app, role: Role = Role.READER) -> int:
    with app.app_context():
        user = User(
            first_name="Ana",
            last_name="Test",
            email=f"{uuid.uuid4().hex}@example.test",
            password_hash="not-a-real-hash",
            date_of_birth=datetime(2000, 1, 1).date(),
            gender=Gender.FEMALE,
            country="RS",
            street="Main",
            street_number="1",
            role=role,
        )
        db.session.add(user)
        db.session.commit()
        return user.id


def user_role(app, user_id: int) -> Role:
    with app.app_context():
        return db.session.scalar(sa.select(User.role).where(User.id == user_id))


def user_email(app, user_id: int) -> str:
    with app.app_context():
        return db.session.scalar(sa.select(User.email).where(User.id == user_id))


def token_for(app, user_id: int) -> str:
    with app.app_context():
        return create_access_token(identity=str(user_id))


def bearer(token: str) -> dict[str, str]:
    return {"Authorization": f"Bearer {token}"}


def add_request(
    app,
    user_id: int,
    status: RoleRequestStatus = RoleRequestStatus.PENDING,
    *,
    created_at: datetime | None = None,
    reason: str | None = None,
) -> int:
    """Insert a request as a decided or pending row would look after a real decision."""
    created = created_at or datetime.now(UTC)
    pending = status is RoleRequestStatus.PENDING
    if reason is None and status is RoleRequestStatus.REJECTED:
        reason = "Not enough detail."
    with app.app_context():
        row = RoleRequest(
            user_id=user_id,
            status=status,
            rejection_reason=reason,
            created_at=created,
            decided_at=None if pending else created + timedelta(minutes=1),
        )
        db.session.add(row)
        db.session.commit()
        return row.id


def requests_of(app, user_id: int) -> list[tuple[RoleRequestStatus, str | None]]:
    with app.app_context():
        rows = db.session.execute(
            sa.select(RoleRequest.status, RoleRequest.rejection_reason)
            .where(RoleRequest.user_id == user_id)
            .order_by(RoleRequest.id)
        )
        return [tuple(row) for row in rows]


def connect(app, token: str | None = None):
    """A Socket.IO test client, authenticated when a token is given."""
    return socketio.test_client(app, auth={} if token is None else {"token": token})


def received(client, name: str) -> list[list]:
    """The argument lists of every `name` event this client received since the last call."""
    return [event["args"] for event in client.get_received() if event["name"] == name]


def assert_error(response, status: int, code: str, fields=None) -> None:
    """The contract's Error schema: exactly error and code, plus details for field errors."""
    assert response.status_code == status, response.get_data(as_text=True)
    body = response.get_json()
    assert body["code"] == code
    assert isinstance(body["error"], str)
    assert body["error"]
    if fields is None:
        assert set(body) == {"error", "code"}
    else:
        assert set(body) == {"error", "code", "details"}
        assert set(body["details"]) == set(fields)
        for messages in body["details"].values():
            assert messages
            assert all(isinstance(message, str) and message for message in messages)


def in_parallel(count: int, call: Callable[[int], object]) -> list:
    """Run call(index) in `count` threads released together; results in index order."""
    barrier = threading.Barrier(count)
    results: list = [None] * count
    errors: list[BaseException] = []

    def run(index: int) -> None:
        try:
            barrier.wait()
            results[index] = call(index)
        except BaseException as exc:
            errors.append(exc)

    threads = [threading.Thread(target=run, args=(i,)) for i in range(count)]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join()
    if errors:
        raise errors[0]
    return results


def start(call: Callable[[], object]) -> Callable[[], object]:
    """Run `call` in a thread now; the returned function joins it and returns its result."""
    outcome: dict[str, object] = {}

    def run() -> None:
        try:
            outcome["value"] = call()
        except BaseException as exc:
            outcome["error"] = exc

    thread = threading.Thread(target=run)
    thread.start()

    def join() -> object:
        thread.join()
        if "error" in outcome:
            raise outcome["error"]
        return outcome["value"]

    return join


def wait_for_lock_waiters(app, count: int, timeout: float = 10.0) -> None:
    """Return once `count` sessions of the test database are blocked waiting for a lock.

    pg_stat_activity is a snapshot per transaction, so every check uses a new connection.
    """
    deadline = time.monotonic() + timeout
    query = sa.text(
        "SELECT count(*) FROM pg_stat_activity "
        "WHERE datname = current_database() AND wait_event_type = 'Lock'"
    )
    with app.app_context():
        while True:
            with db.engine.connect() as connection:
                waiting = connection.scalar(query)
            if waiting >= count:
                return
            if time.monotonic() > deadline:
                raise AssertionError(f"expected {count} lock waiters, found {waiting}")
            time.sleep(0.005)


@contextmanager
def user_row_locked(app, user_id: int) -> Iterator[sa.Connection]:
    """Hold the user's row lock in a separate PostgreSQL session, as a concurrent writer would.

    The caller may run statements on the yielded connection; leaving the block commits them.
    """
    with app.app_context(), db.engine.connect() as connection:
        transaction = connection.begin()
        connection.execute(
            sa.text("SELECT id FROM users WHERE id = :id FOR UPDATE"), {"id": user_id}
        )
        try:
            yield connection
        except BaseException:
            transaction.rollback()
            raise
        transaction.commit()
