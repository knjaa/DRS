import os

import fakeredis
import pytest
import sqlalchemy as sa

from app import create_app
from app.config import load_config
from app.extensions import db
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

    def _make(**overrides):
        settings = load_config({"APP_ENV": "testing", TEST_DATABASE_ENV: test_database_url})
        settings.update(overrides)
        app = create_app(settings, redis_client=redis_client)
        apps.append(app)
        with app.app_context():
            db.create_all()
        return app

    yield _make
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
