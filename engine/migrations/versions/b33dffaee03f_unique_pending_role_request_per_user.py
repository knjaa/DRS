"""unique pending role request per user

At most one pending author request per user (R9). PostgreSQL stores the member names of the
role_request_status enum, so the predicate compares with 'PENDING'. Existing duplicates stop
the upgrade instead of being deleted: an administrator decides them first.

Revision ID: b33dffaee03f
Revises: 9afd918dc71e
Create Date: 2026-12-17 15:08:27.860311

"""

import sqlalchemy as sa
from alembic import op

# revision identifiers, used by Alembic.
revision = "b33dffaee03f"
down_revision = "9afd918dc71e"
branch_labels = None
depends_on = None


def upgrade():
    duplicates = op.get_bind().scalar(
        sa.text(
            "SELECT count(*) FROM (SELECT user_id FROM role_requests WHERE status = 'PENDING' "
            "GROUP BY user_id HAVING count(*) > 1) AS duplicated"
        )
    )
    if duplicates:
        raise RuntimeError(
            f"{duplicates} user(s) have more than one pending role request. Decide the extra "
            "requests (approve or reject them) before applying this migration; nothing was "
            "changed or deleted."
        )
    with op.batch_alter_table("role_requests", schema=None) as batch_op:
        batch_op.create_index(
            "uq_role_requests_user_pending",
            ["user_id"],
            unique=True,
            postgresql_where=sa.text("status = 'PENDING'"),
        )


def downgrade():
    with op.batch_alter_table("role_requests", schema=None) as batch_op:
        batch_op.drop_index(
            "uq_role_requests_user_pending", postgresql_where=sa.text("status = 'PENDING'")
        )
