"""Migrations and schema tooling against the empty PostgreSQL test database.

Covers what PostgreSQL adds over a plain table comparison: the advisory migration lock, enum
types and named CHECK constraints (`schema diff`), and the legacy `create_all()` guard.
"""

import pytest
import sqlalchemy as sa
from flask_migrate import downgrade

from app.extensions import db
from app.services.schema import MIGRATIONS_DIR, LegacySchemaError, schema_status, upgrade_schema


def table_names(app) -> set[str]:
    with app.app_context():
        return set(sa.inspect(db.engine).get_table_names())


def test_migrations_build_exactly_the_model_schema(migration_app):
    with migration_app.app_context():
        assert schema_status() == "pending"
        upgrade_schema()
        assert schema_status() == "ok"
    result = migration_app.test_cli_runner().invoke(args=["schema", "diff"])
    assert result.exit_code == 0, result.output
    assert "matches the SQLAlchemy models" in result.output


def test_upgrade_is_idempotent_and_reversible(migration_app):
    with migration_app.app_context():
        upgrade_schema()
        upgrade_schema()  # second run: already at head, nothing to do
        assert schema_status() == "ok"
        downgrade(directory=str(MIGRATIONS_DIR), revision="base")
        assert table_names(migration_app) == {"alembic_version"}
        with db.engine.connect() as connection:  # the downgrade also drops the enum types
            assert connection.scalar(sa.text("SELECT count(*) FROM pg_enum")) == 0
        upgrade_schema()
        assert schema_status() == "ok"


def test_upgrade_refuses_a_database_built_by_create_all(migration_app):
    with migration_app.app_context():
        db.create_all()
        with pytest.raises(LegacySchemaError, match=r"created by db\.create_all\(\)"):
            upgrade_schema()
    assert "alembic_version" not in table_names(migration_app)  # nothing was stamped or changed

    result = migration_app.test_cli_runner().invoke(args=["schema", "upgrade"])
    assert result.exit_code != 0
    assert "Refusing to migrate it automatically" in result.output


def test_schema_diff_reports_drift(migration_app):
    with migration_app.app_context():
        upgrade_schema()
        with db.engine.begin() as connection:
            connection.execute(sa.text("DROP TABLE favorites"))
    result = migration_app.test_cli_runner().invoke(args=["schema", "diff"])
    assert result.exit_code == 1
    assert "favorites" in result.output


def test_health_is_degraded_until_migrations_are_applied(migration_app, monkeypatch):
    monkeypatch.setenv("RENDER_GIT_COMMIT", "A" * 40)
    http = migration_app.test_client()
    response = http.get("/api/health")
    assert response.status_code == 503
    assert response.get_json()["commit_sha"] == "a" * 40
    assert response.cache_control.no_store
    assert response.get_json()["checks"]["migrations"] == "pending"

    with migration_app.app_context():
        upgrade_schema()
    monkeypatch.delenv("RENDER_GIT_COMMIT")
    response = http.get("/api/health")
    assert response.status_code == 200
    assert response.get_json()["commit_sha"] is None
    checks = response.get_json()["checks"]
    assert checks["migrations"] == "ok"
    assert checks["database"] == "ok"
