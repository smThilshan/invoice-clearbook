"""a run's outlet (decision 108)

The outlet every document of a run belongs to, chosen when it starts; null (every existing run)
= chosen on each document. One nullable column: nothing existing changes.

Revision ID: 3d7196cbeb1f
Revises: de3cdc36c95f
Create Date: 2026-11-27 10:02:59.045665+00:00
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "3d7196cbeb1f"
down_revision: str | Sequence[str] | None = "de3cdc36c95f"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.add_column("runs", sa.Column("outlet", sa.String(length=64), nullable=True))


def downgrade() -> None:
    op.drop_column("runs", "outlet")
