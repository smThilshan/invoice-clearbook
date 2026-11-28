"""one SharePoint sign-in per user (decision 113)

Each Workbench user keeps their own read-only SharePoint sign-in. The existing sign-in stays,
as its owner's (`connected_by`); were there several for one user, only the newest is kept.

Revision ID: af0b4b0bd429
Revises: 97f59dad2bec
Create Date: 2026-11-28 05:28:06.366566+00:00
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "af0b4b0bd429"
down_revision: str | Sequence[str] | None = "97f59dad2bec"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.execute(
        """
        DELETE FROM sharepoint_connections older
        USING sharepoint_connections newer
        WHERE lower(older.connected_by) = lower(newer.connected_by)
          AND older.created_at < newer.created_at
        """
    )
    op.create_index(
        "uq_sharepoint_connections_user",
        "sharepoint_connections",
        [sa.literal_column("lower(connected_by)")],
        unique=True,
    )


def downgrade() -> None:
    op.drop_index("uq_sharepoint_connections_user", table_name="sharepoint_connections")
