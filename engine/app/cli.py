"""`flask schema ...` commands (run with `flask --app wsgi schema <command>`)."""

import click
from flask import Flask
from flask.cli import AppGroup

from .services.schema import LegacySchemaError, schema_differences, upgrade_schema

schema_cli = AppGroup("schema", help="Apply and verify database migrations.")


@schema_cli.command("upgrade")
def upgrade_command() -> None:
    """Migrate to the latest revision (locked, refuses create_all() databases, idempotent)."""
    try:
        upgrade_schema()
    except LegacySchemaError as exc:
        raise click.ClickException(str(exc)) from None
    click.echo("Database schema is at the latest migration.")


@schema_cli.command("diff")
def diff_command() -> None:
    """Compare the database with the models; exit code 1 if they differ."""
    problems = schema_differences()
    if not problems:
        click.echo("Database schema matches the SQLAlchemy models.")
        return
    for problem in problems:
        click.echo(f"- {problem}", err=True)
    raise click.ClickException(f"{len(problems)} schema difference(s) found")


def register_cli(app: Flask) -> None:
    app.cli.add_command(schema_cli)
