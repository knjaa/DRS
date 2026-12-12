"""The disposable PostgreSQL test database and the checks that guard it.

Tests read the database only from ``TEST_DATABASE_URL`` (start one with
``docker compose -f docker-compose.test.yml up -d --wait``; see CONTRIBUTING.md). Fixtures drop
and recreate its ``public`` schema, so before any of that this module refuses every database
that is not provably a local, dedicated test database:

* PostgreSQL only (never SQLite);
* host is the local machine (never Neon, Render or another remote server);
* database name ends in ``_test`` (never the development ``drs`` database);
* not the database ``DATABASE_URL`` points at (development or production settings);
* the server confirms the database name (``current_database()``) before anything is dropped.
"""

import os

import sqlalchemy as sa
from sqlalchemy.engine import URL, make_url
from sqlalchemy.exc import ArgumentError

TEST_DATABASE_ENV = "TEST_DATABASE_URL"
LOCAL_HOSTS = {"localhost", "127.0.0.1", "::1"}
TEST_NAME_SUFFIX = "_test"


class UnsafeTestDatabaseError(RuntimeError):
    """The configured database must not be used for destructive tests. Never includes secrets."""


def _parse(value: str, name: str) -> URL:
    try:
        return make_url(value)
    except ArgumentError:
        raise UnsafeTestDatabaseError(f"{name} is not a valid database URL") from None


def _server(url: URL) -> tuple[str, int, str]:
    host = (url.host or "").lower()
    # localhost, 127.0.0.1 and ::1 are the same server: compare them as one host.
    return ("local" if host in LOCAL_HOSTS else host, url.port or 5432, url.database or "")


def _same_database(a: URL, b: URL) -> bool:
    return _server(a) == _server(b)


def check_test_database_url(value: str | None, environ=None) -> URL:
    """Validate the URL without connecting. Returns it parsed; raises UnsafeTestDatabaseError."""
    environ = os.environ if environ is None else environ
    if not value:
        raise UnsafeTestDatabaseError(
            f"{TEST_DATABASE_ENV} is not set: start the test database "
            "(docker compose -f docker-compose.test.yml up -d --wait) and export "
            f"{TEST_DATABASE_ENV} as described in CONTRIBUTING.md"
        )
    url = _parse(value, TEST_DATABASE_ENV)
    if url.get_backend_name() != "postgresql":
        raise UnsafeTestDatabaseError(f"{TEST_DATABASE_ENV} must be a PostgreSQL URL")
    if (url.host or "").lower() not in LOCAL_HOSTS:
        raise UnsafeTestDatabaseError(
            f"{TEST_DATABASE_ENV} must point to a database on this machine (localhost)"
        )
    if not (url.database or "").endswith(TEST_NAME_SUFFIX):
        raise UnsafeTestDatabaseError(
            f"{TEST_DATABASE_ENV} database name must end with '{TEST_NAME_SUFFIX}'"
        )
    other = environ.get("DATABASE_URL", "").strip()
    if other:
        try:
            other_url = make_url(other)
        except ArgumentError:
            other_url = None
        if other_url is not None and _same_database(url, other_url):
            raise UnsafeTestDatabaseError(
                f"{TEST_DATABASE_ENV} must not be the database DATABASE_URL points at"
            )
    return url


def verify_server_identity(engine: sa.Engine, url: URL) -> None:
    """The connected server must report the expected test database name."""
    with engine.connect() as connection:
        name = connection.scalar(sa.text("SELECT current_database()"))
    if name != url.database or not name.endswith(TEST_NAME_SUFFIX):
        raise UnsafeTestDatabaseError("connected database is not the expected test database")


def reset_schema(engine: sa.Engine) -> None:
    """Drop everything in the test database (tables, enum types, alembic_version).

    Callers must have run `check_test_database_url` and `verify_server_identity` first. A lock
    timeout makes a leaked open connection fail the test instead of hanging the run."""
    with engine.begin() as connection:
        connection.execute(sa.text("SET LOCAL lock_timeout = '5s'"))
        connection.execute(sa.text("DROP SCHEMA public CASCADE"))
        connection.execute(sa.text("CREATE SCHEMA public"))
