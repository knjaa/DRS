"""Track Engine-created location assets separately from legacy image URLs."""

import sqlalchemy as sa
from alembic import op

revision = "67a20d356b9c"
down_revision = "b33dffaee03f"
branch_labels = None
depends_on = None


def upgrade():
    op.create_table(
        "location_images",
        sa.Column("url", sa.String(500), primary_key=True),
        sa.Column("asset_id", sa.String(80), nullable=False),
        sa.Column("backend", sa.String(20), nullable=False),
        sa.Column("account", sa.Text(), nullable=False),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
    )


def downgrade():
    op.drop_table("location_images")
