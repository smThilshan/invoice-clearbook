from datetime import datetime
from typing import Any

from sqlalchemy import String, Text
from sqlalchemy.dialects.postgresql import JSONB
from sqlalchemy.orm import Mapped, mapped_column

from app.domain.enums import AccountingProvider
from app.models.base import Base, ClientScoped, Timestamps, UuidPk, str_enum


class PendingSignIn(UuidPk, ClientScoped, Timestamps, Base):
    """A finished sign-in to an accounting system whose login opens several organisations,
    waiting for an admin to choose this client's (decision 110). Kept for minutes only, used once.
    Tokens are encrypted (settings.token_key), never logged or shown; `reference` is the random,
    unguessable value the Workbench is given, never the row's id."""

    __tablename__ = "pending_sign_ins"

    reference: Mapped[str] = mapped_column(String(64), unique=True)
    provider: Mapped[AccountingProvider] = mapped_column(str_enum(AccountingProvider, "provider"))
    region: Mapped[str | None] = mapped_column(String(16))
    access_token: Mapped[str] = mapped_column(Text)  # encrypted
    refresh_token: Mapped[str] = mapped_column(Text)  # encrypted
    token_expires_at: Mapped[datetime]
    scopes: Mapped[str] = mapped_column(Text, default="")
    # The organisations the login opens, as the provider listed them:
    # [{"organisation_id", "name", "connection_id"}]. Only one of these can be chosen.
    organisations: Mapped[list[Any]] = mapped_column(JSONB)
    back: Mapped[str] = mapped_column(String(16))  # the Workbench page the sign-in started from
    expires_at: Mapped[datetime]  # after this, the choice is refused and the row removed
