"""Migrations and schema tooling against a throw-away SQLite file.

PostgreSQL-specific behaviour (advisory lock, enum types, legacy adoption) is verified by the
Docker integration job; these tests keep the migration in step with the models on every run.
"""

import pytest
import sqlalchemy as sa
from flask_migrate import downgrade

from app import create_app
from app.config import load_config
from app.extensions import db
from app.services.schema import MIGRATIONS_DIR, LegacySchemaError, schema_status, upgrade_schema


@pytest.fixture
def file_app(tmp_path, redis_client):
    settings = load_config({"APP_ENV": "testing"})
    settings["SQLALCHEMY_DATABASE_URI"] = f"sqlite:///{tmp_path / 'schema.db'}"
    app = create_app(settings, redis_client=redis_client)
    yield app
    with app.app_context():
        db.engine.dispose()


def table_names(app) -> set[str]:
    with app.app_context():
        return set(sa.inspect(db.engine).get_table_names())


def test_migrations_build_exactly_the_model_schema(file_app):
    with file_app.app_context():
        assert schema_status() == "pending"
        upgrade_schema()
        assert schema_status() == "ok"
    result = file_app.test_cli_runner().invoke(args=["schema", "diff"])
    assert result.exit_code == 0, result.output
    assert "matches the SQLAlchemy models" in result.output


def test_upgrade_is_idempotent_and_reversible(file_app):
    with file_app.app_context():
        upgrade_schema()
        upgrade_schema()  # second run: already at head, nothing to do
        assert schema_status() == "ok"
        downgrade(directory=str(MIGRATIONS_DIR), revision="base")
        assert table_names(file_app) == {"alembic_version"}
        upgrade_schema()
        assert schema_status() == "ok"


def test_upgrade_refuses_a_database_built_by_create_all(file_app):
    with file_app.app_context():
        db.create_all()
        with pytest.raises(LegacySchemaError, match=r"created by db\.create_all\(\)"):
            upgrade_schema()
    assert "alembic_version" not in table_names(file_app)  # nothing was stamped or changed

    result = file_app.test_cli_runner().invoke(args=["schema", "upgrade"])
    assert result.exit_code != 0
    assert "Refusing to migrate it automatically" in result.output


def test_schema_diff_reports_drift(file_app):
    with file_app.app_context():
        upgrade_schema()
        with db.engine.begin() as connection:
            connection.execute(sa.text("DROP TABLE favorites"))
    result = file_app.test_cli_runner().invoke(args=["schema", "diff"])
    assert result.exit_code == 1
    assert "favorites" in result.output


def test_health_is_degraded_until_migrations_are_applied(file_app):
    http = file_app.test_client()
    response = http.get("/api/health")
    assert response.status_code == 503
    assert response.get_json()["checks"]["migrations"] == "pending"

    with file_app.app_context():
        upgrade_schema()
    checks = http.get("/api/health").get_json()["checks"]
    assert checks["migrations"] == "ok"
    assert checks["database"] == "ok"
