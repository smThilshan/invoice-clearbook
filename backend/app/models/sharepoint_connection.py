from datetime import datetime

from sqlalchemy import Index, String, Text, false, func
from sqlalchemy.orm import Mapped, mapped_column

from app.models.base import Base, Timestamps, UuidPk


class SharePointConnection(UuidPk, Timestamps, Base):
    """A Workbench user's own read-only sign-in to Missan's SharePoint (decisions 83, 113): one
    per user, used when they browse and for the runs they start, so each sees only what
    SharePoint lets them see.

    Without client_id (rule 10, like users): it is a Missan user's own access, used for every
    client, and holds no client data. Tokens are stored encrypted (settings.token_key), never
    logged."""

    __tablename__ = "sharepoint_connections"

    account_name: Mapped[str] = mapped_column(String(255))  # whose SharePoint access this is
    account_email: Mapped[str] = mapped_column(String(254))
    access_token: Mapped[str] = mapped_column(Text)  # encrypted
    refresh_token: Mapped[str] = mapped_column(Text)  # encrypted
    expires_at: Mapped[datetime]  # when the access token stops working
    # The Workbench user whose sign-in this is (their email): one each (decision 113).
    connected_by: Mapped[str] = mapped_column(String(128))
    # Microsoft refused the stored sign-in for good: browsing and fetching wait for a new one.
    needs_reconnect: Mapped[bool] = mapped_column(default=False, server_default=false())
    reconnect_reason: Mapped[str | None] = mapped_column(Text)

    __table_args__ = (
        Index("uq_sharepoint_connections_user", func.lower(connected_by), unique=True),
    )
