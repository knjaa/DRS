"""PostgreSQL-only configuration, test-database safety, isolation and PostgreSQL constraints."""

from datetime import date

import pytest
import sqlalchemy as sa
from sqlalchemy.exc import DataError, IntegrityError

from app.config import ConfigError, load_config
from app.extensions import db
from app.models import Catch, Comment, Difficulty, Gender, Location, Rating, Role, User
from tests.database import (
    UnsafeTestDatabaseError,
    check_test_database_url,
    reset_schema,
    verify_server_identity,
)

LOCAL_TEST = "postgresql+psycopg://drs_test:pw@127.0.0.1:55432/drs_test"

# --- configuration: PostgreSQL only, tests never use DATABASE_URL ------------------------------


@pytest.mark.parametrize("app_env", ["development", "testing", "production"])
def test_sqlite_is_rejected_in_every_environment(app_env):
    variable = "TEST_DATABASE_URL" if app_env == "testing" else "DATABASE_URL"
    with pytest.raises(ConfigError, match="SQLite is not allowed"):
        load_config({"APP_ENV": app_env, variable: "sqlite:///drs.db"})


def test_testing_requires_its_own_database_url():
    production_like = "postgresql+psycopg://drs:secret@ep-example.neon.tech/drs"
    with pytest.raises(ConfigError, match="TEST_DATABASE_URL is required") as info:
        load_config({"APP_ENV": "testing", "DATABASE_URL": production_like})
    assert "secret" not in str(info.value)


def test_testing_ignores_database_url():
    cfg = load_config(
        {
            "APP_ENV": "testing",
            "DATABASE_URL": "postgresql+psycopg://drs:drs@localhost:5432/drs",
            "TEST_DATABASE_URL": LOCAL_TEST,
        }
    )
    assert cfg["SQLALCHEMY_DATABASE_URI"] == LOCAL_TEST


# --- destructive-fixture guard -----------------------------------------------------------------


@pytest.mark.parametrize(
    ("url", "reason"),
    [
        ("", "is not set"),
        ("not a url", "not a valid database URL"),
        ("sqlite:///drs_test.db", "PostgreSQL"),
        ("postgresql+psycopg://u:p@ep-cool-1.eu-central-1.aws.neon.tech/drs_test", "this machine"),
        ("postgresql+psycopg://u:p@db.internal:5432/drs_test", "this machine"),
        ("postgresql+psycopg://drs:drs@localhost:5432/drs", "must end with '_test'"),
        ("postgresql+psycopg://drs:drs@localhost:5432/drs_test_backup", "must end with '_test'"),
    ],
)
def test_unsafe_test_databases_are_refused(url, reason):
    with pytest.raises(UnsafeTestDatabaseError, match=reason) as info:
        check_test_database_url(url, environ={})
    assert ":p@" not in str(info.value)


def test_the_configured_application_database_is_refused():
    same = "postgresql+psycopg://other:pw@localhost:55432/drs_test"
    with pytest.raises(UnsafeTestDatabaseError, match="DATABASE_URL points at"):
        check_test_database_url(LOCAL_TEST, environ={"DATABASE_URL": same})


def test_a_local_dedicated_test_database_is_accepted():
    dev = {"DATABASE_URL": "postgresql+psycopg://drs:drs@localhost:5432/drs"}
    assert check_test_database_url(LOCAL_TEST, environ=dev).database == "drs_test"


def test_server_identity_is_verified(test_database_url):
    url = check_test_database_url(test_database_url)
    engine = sa.create_engine(url, poolclass=sa.NullPool)
    try:
        verify_server_identity(engine, url)  # the real test database passes
        with pytest.raises(UnsafeTestDatabaseError, match="not the expected"):
            verify_server_identity(engine, url.set(database="other_test"))
    finally:
        engine.dispose()


# --- isolation ---------------------------------------------------------------------------------


def make_user(email="angler@drs.test", role=Role.READER) -> User:
    return User(
        first_name="Test",
        last_name="Angler",
        email=email,
        password_hash="x",
        date_of_birth=date(2000, 1, 1),
        gender=Gender.OTHER,
        country="RS",
        street="Obala",
        street_number="1",
        role=role,
    )


def add_author_and_location(app) -> tuple[int, int]:
    with app.app_context():
        author = make_user()
        db.session.add(author)
        db.session.flush()
        location = Location(**_location_fields(author.id))
        db.session.add(location)
        db.session.commit()
        return author.id, location.id


@pytest.mark.parametrize("run", [1, 2])
def test_each_test_starts_with_an_empty_database(app, run):
    # Runs twice: the second run would find the first run's user if isolation failed.
    with app.app_context():
        assert db.session.scalar(sa.select(sa.func.count()).select_from(User)) == 0
        db.session.add(make_user())
        db.session.commit()


def test_several_apps_share_the_database_within_one_test(make_app):
    first, second = make_app(), make_app(SYSTEM_DIAGNOSTICS_ENABLED=False)
    with first.app_context():
        db.session.add(make_user())
        db.session.commit()
    with second.app_context():
        assert db.session.scalar(sa.select(User.email)) == "angler@drs.test"


def test_schema_reset_removes_tables_and_enum_types(clean_database):
    with clean_database.begin() as connection:
        connection.execute(sa.text("CREATE TYPE leftover AS ENUM ('a')"))
        connection.execute(sa.text("CREATE TABLE leftover_table (id int)"))
    reset_schema(clean_database)
    with clean_database.connect() as connection:
        assert sa.inspect(connection).get_table_names() == []
        assert (
            connection.scalar(sa.text("SELECT count(*) FROM pg_type WHERE typname='leftover'")) == 0
        )


# --- PostgreSQL constraints, enums and relationships -------------------------------------------


def commit_fails(app, exc_type, *objects):
    with app.app_context():
        db.session.add_all(objects)
        with pytest.raises(exc_type):
            db.session.commit()
        db.session.rollback()


def test_unique_email(app):
    with app.app_context():
        db.session.add(make_user())
        db.session.commit()
    commit_fails(app, IntegrityError, make_user())


def test_enum_type_rejects_unknown_values(app):
    with app.app_context(), db.engine.begin() as connection, pytest.raises(DataError):
        connection.execute(
            sa.text(
                "INSERT INTO users (first_name, last_name, email, password_hash, date_of_birth,"
                " gender, country, street, street_number, role, created_at) VALUES "
                "('a','b','c@drs.test','x','2000-01-01','other','RS','s','1','superuser', now())"
            )
        )


def test_check_constraints(app):
    author_id, location_id = add_author_and_location(app)
    bad = [
        Location(**{**_location_fields(author_id), "latitude": 91}),
        Rating(user_id=author_id, location_id=location_id, value=6),
        Catch(
            user_id=author_id,
            location_id=location_id,
            species="som",
            weight_kg=0,
            length_cm=10,
            caught_on=date(2026, 1, 1),
        ),
    ]
    for obj in bad:
        commit_fails(app, IntegrityError, obj)


def _location_fields(author_id):
    return {
        "author_id": author_id,
        "name": "x",
        "latitude": 0,
        "longitude": 0,
        "water_type": "lake",
        "difficulty": Difficulty.ADVANCED,
    }


def test_foreign_keys_and_cascading_deletes(app):
    commit_fails(app, IntegrityError, Location(**_location_fields(999_999)))
    author_id, location_id = add_author_and_location(app)
    with app.app_context():
        db.session.add(
            Comment(user_id=author_id, location_id=location_id, title="t", text="nice spot")
        )
        db.session.add(Rating(user_id=author_id, location_id=location_id, value=5))
        db.session.commit()
        # Deleting the user in SQL relies on PostgreSQL ON DELETE CASCADE, not the ORM.
        db.session.execute(sa.delete(User))
        db.session.commit()
        for model in (Location, Comment, Rating):
            assert db.session.scalar(sa.select(sa.func.count()).select_from(model)) == 0
