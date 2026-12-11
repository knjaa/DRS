"""Database schema management on top of Flask-Migrate / Alembic (decision D11).

* `upgrade_schema()`  - the only way the schema is changed at start-up (Docker `migrate` service).
  Serialised with a PostgreSQL advisory lock, refuses to touch a database that was created by
  the old `db.create_all()` (tables present, no Alembic version), and is a no-op at head.
* `schema_status()`   - used by /api/health: is the database at the migration head?
* `schema_differences()` - compares a live database with the SQLAlchemy models; used to verify a
  legacy database before it is explicitly stamped, and in CI to catch model/migration drift.
"""

from collections.abc import Iterator
from contextlib import contextmanager
from functools import lru_cache
from pathlib import Path

import sqlalchemy as sa
from alembic.autogenerate import compare_metadata
from alembic.migration import MigrationContext
from alembic.script import ScriptDirectory
from flask_migrate import upgrade

from ..extensions import db

MIGRATIONS_DIR = Path(__file__).resolve().parents[2] / "migrations"
# Arbitrary constant shared by every process that may run migrations ("DRS" + "MIG").
MIGRATION_LOCK_ID = 0x4452_534D_4947


class LegacySchemaError(RuntimeError):
    """The database has application tables but no Alembic version (made by db.create_all())."""


@lru_cache(maxsize=1)
def expected_heads() -> frozenset[str]:
    return frozenset(ScriptDirectory(str(MIGRATIONS_DIR)).get_heads())


def current_heads(connection: sa.Connection) -> frozenset[str]:
    return frozenset(MigrationContext.configure(connection).get_current_heads())


def schema_status() -> str:
    """ "ok" when the database is at the migration head, "pending" otherwise."""
    with db.engine.connect() as connection:
        return "ok" if current_heads(connection) == expected_heads() else "pending"


@contextmanager
def _migration_lock() -> Iterator[None]:
    """Session-level advisory lock: concurrent `upgrade_schema()` calls (several deploys or
    replicas) run one after another; the later ones find the schema at head and do nothing."""
    if db.engine.dialect.name != "postgresql":
        yield
        return
    with db.engine.connect() as connection:
        connection.execute(sa.text("SELECT pg_advisory_lock(:id)"), {"id": MIGRATION_LOCK_ID})
        connection.commit()
        try:
            yield
        finally:
            connection.execute(sa.text("SELECT pg_advisory_unlock(:id)"), {"id": MIGRATION_LOCK_ID})
            connection.commit()


def _check_not_legacy() -> None:
    with db.engine.connect() as connection:
        if current_heads(connection):
            return
        existing = set(sa.inspect(connection).get_table_names())
    legacy = sorted(existing & set(db.metadata.tables))
    if legacy:
        raise LegacySchemaError(
            "The database already contains application tables "
            f"({', '.join(legacy)}) but no Alembic version: it was created by db.create_all(). "
            "Refusing to migrate it automatically. Follow 'Adopting a database created by "
            "db.create_all()' in docs/architecture.md (verify with `flask schema diff`, then "
            "stamp explicitly)."
        )


def upgrade_schema() -> None:
    with _migration_lock():
        _check_not_legacy()
        upgrade(directory=str(MIGRATIONS_DIR))


def schema_differences() -> list[str]:
    """Human-readable differences between the live database and the models ([] = identical)."""
    with db.engine.connect() as connection:
        context = MigrationContext.configure(connection, opts={"compare_type": True})
        problems = [_describe(diff) for diff in compare_metadata(context, db.metadata)]
        if connection.dialect.name == "postgresql":
            problems += _postgres_differences(connection)
    return problems


def _describe(diff: object) -> str:
    if isinstance(diff, list):  # column-level changes come grouped per column
        return "; ".join(_describe(d) for d in diff)
    return " ".join(str(part) for part in diff) if isinstance(diff, tuple) else str(diff)


def _postgres_differences(connection: sa.Connection) -> list[str]:
    """Checks Alembic's comparison skips: enum labels and named CHECK constraints."""
    problems = []
    enums: dict[str, tuple[str, ...]] = {}
    for table in db.metadata.tables.values():
        for column in table.columns:
            if isinstance(column.type, sa.Enum) and column.type.name:
                enums[column.type.name] = tuple(column.type.enums)
        expected_checks = {
            c.name for c in table.constraints if isinstance(c, sa.CheckConstraint) and c.name
        }
        actual_checks = set(
            connection.scalars(
                sa.text(
                    "SELECT conname FROM pg_constraint "
                    "WHERE contype = 'c' AND conrelid = to_regclass(:table)"
                ),
                {"table": table.name},
            )
        )
        if expected_checks != actual_checks:
            problems.append(
                f"check constraints on {table.name}: expected {sorted(expected_checks)}, "
                f"found {sorted(actual_checks)}"
            )
    for name, expected in sorted(enums.items()):
        actual = tuple(
            connection.scalars(
                sa.text(
                    "SELECT e.enumlabel FROM pg_type t JOIN pg_enum e ON e.enumtypid = t.oid "
                    "WHERE t.typname = :name ORDER BY e.enumsortorder"
                ),
                {"name": name},
            )
        )
        if actual != expected:
            problems.append(f"enum type {name}: expected {list(expected)}, found {list(actual)}")
    return problems
