import os

import fakeredis
import pytest
import sqlalchemy as sa

from app import create_app, realtime
from app.config import load_config
from app.extensions import db, socketio
from tests.database import (
    TEST_DATABASE_ENV,
    UnsafeTestDatabaseError,
    check_test_database_url,
    reset_schema,
    verify_server_identity,
)


@pytest.fixture
def redis_client():
    return fakeredis.FakeRedis(decode_responses=True)


@pytest.fixture(scope="session")
def test_database_url() -> str:
    """The verified, disposable PostgreSQL test database (TEST_DATABASE_URL).

    Fails every database test (never skips) when the variable is missing or unsafe. The
    identity check runs once per session, before the first schema reset."""
    value = os.environ.get(TEST_DATABASE_ENV, "").strip()
    try:
        url = check_test_database_url(value)
        engine = sa.create_engine(url, poolclass=sa.NullPool)
        try:
            verify_server_identity(engine, url)
        finally:
            engine.dispose()
    except UnsafeTestDatabaseError as exc:
        pytest.fail(str(exc), pytrace=False)
    except sa.exc.OperationalError as exc:
        pytest.fail(
            f"cannot connect to the test database ({exc.__class__.__name__}); is it running? "
            "docker compose -f docker-compose.test.yml up -d --wait",
            pytrace=False,
        )
    return value


@pytest.fixture
def clean_database(test_database_url):
    """An empty test database before and after the test. Yields a NullPool engine."""
    engine = sa.create_engine(test_database_url, poolclass=sa.NullPool)
    reset_schema(engine)
    yield engine
    reset_schema(engine)
    engine.dispose()


def _dispose(app) -> None:
    with app.app_context():
        db.session.remove()
        db.engine.dispose()  # release every pooled connection before the schema is dropped


@pytest.fixture
def make_app(redis_client, test_database_url, clean_database):
    """Factory for Engines in APP_ENV=testing on the empty PostgreSQL test database, with the
    tables created from the models. Several apps in one test share that database; all of them
    are disposed and the schema is dropped afterwards, so no data reaches the next test."""
    apps = []
    supervisors = []
    start = socketio.start_background_task

    def track_supervisor(target, *args, **kwargs):
        task = start(target, *args, **kwargs)
        if target is realtime._supervise:
            # _supervise(app, sid, ...). Each create_app replaces socketio.server.
            supervisors.append((socketio.server, args[1], task))
        return task

    def _make(**overrides):
        settings = load_config({"APP_ENV": "testing", TEST_DATABASE_ENV: test_database_url})
        settings.update(overrides)
        app = create_app(settings, redis_client=redis_client)
        apps.append(app)
        with app.app_context():
            db.create_all()
        return app

    with pytest.MonkeyPatch.context() as patch:
        patch.setattr(socketio, "start_background_task", track_supervisor)
        yield _make

    # Disconnect signals shutdown, but re-authorisation may still be querying PostgreSQL.
    for server, sid, _ in supervisors:
        server.disconnect(sid, namespace="/")
    for _, sid, task in supervisors:
        task.join(timeout=5)
        assert not task.is_alive(), f"Socket.IO supervisor for {sid} did not stop"
    for app in apps:
        _dispose(app)


@pytest.fixture
def app(make_app):
    return make_app()


@pytest.fixture
def migration_app(redis_client, test_database_url, clean_database):
    """Engine on an *empty* test database (no tables) for migration and schema-tool tests."""
    settings = load_config({"APP_ENV": "testing", TEST_DATABASE_ENV: test_database_url})
    app = create_app(settings, redis_client=redis_client)
    yield app
    _dispose(app)
