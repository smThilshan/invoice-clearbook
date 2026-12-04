"""Who did what to a document, and when (decision 115): read from what is already recorded, never
stored again. The status log (`audit_log`, written by every `transition()`), the run that took the
document in (`runs.created_by`) and who pressed Send (`outbox.released_by`).

People are shown by their Workbench name; an address that is no longer a user is shown as it is,
so nothing is hidden. Clearbook's own steps have no person (`by` is None). The reading steps
(read, extracted, checked, in review) are one event, "read".
"""

import uuid
from collections.abc import Sequence
from dataclasses import dataclass
from datetime import datetime
from enum import StrEnum
from typing import Any

from sqlalchemy import func, select
from sqlalchemy.orm import Session

from app.domain.enums import DocumentStatus as S
from app.models import AuditLog, Document, Outbox, Run, User

SYSTEM = "system:"
READING = {S.CAPTURED, S.READ, S.EXTRACTED, S.VERIFIED}  # the steps before the review


class Event(StrEnum):
    RUN_STARTED = "run_started"
    READ = "read"  # read, extracted and checked by Clearbook
    READ_FAILED = "read_failed"
    READ_AGAIN = "read_again"  # a person asked for it to be read again
    PARKED = "parked"  # not a document to post
    UNPARKED = "unparked"
    APPROVED = "approved"
    APPROVAL_UNDONE = "approval_undone"
    SENT = "sent"  # a person pressed Send
    POSTED = "posted"
    SEND_FAILED = "send_failed"  # the accounting system refused it: back to review
    SENT_BACK = "sent_back"  # a person sent a failed send back to review
    DELETED_THERE = "deleted_there"  # deleted in the accounting system: back to review
    REJECTED = "rejected"
    BROUGHT_BACK = "brought_back"  # out of Rejected
    OTHER = "other"


@dataclass(frozen=True, slots=True)
class Entry:
    at: datetime
    event: Event
    by: str | None  # the person's name; None = Clearbook itself
    reason: str | None = None
    arrived_as: str | None = None  # posted: how it arrived there (decision 114)


@dataclass(frozen=True, slots=True)
class Who:
    """For a list row: who approved it, and who pressed Send (when someone did)."""

    approved_by: str | None
    sent_by: str | None


def history(session: Session, document: Document) -> list[Entry]:
    """The document's events, oldest first."""
    names = _names(session)
    entries: list[Entry] = []
    run = session.get(Run, document.run_id)
    if run is not None and run.created_by:
        entries.append(Entry(run.created_at, Event.RUN_STARTED, _name(run.created_by, names)))
    rows = session.scalars(
        select(AuditLog).where(AuditLog.document_id == document.id).order_by(AuditLog.id)
    )
    entries += _events(list(rows), names)
    for outbox in session.scalars(
        select(Outbox).where(Outbox.document_id == document.id, Outbox.released_by.is_not(None))
    ):
        when = outbox.released_at or outbox.created_at
        entries.append(Entry(when, Event.SENT, _name(outbox.released_by or "", names)))
    return sorted(entries, key=lambda e: e.at)  # stable: same-time events keep their order


def who_did(session: Session, documents: Sequence[Document]) -> dict[uuid.UUID, Who]:
    """A page of rows at once: three queries, whatever the number of documents."""
    ids = [d.id for d in documents]
    if not ids:
        return {}
    names = _names(session)
    latest_approval = (
        select(AuditLog.document_id, func.max(AuditLog.id).label("id"))
        .where(AuditLog.document_id.in_(ids), AuditLog.to_status == S.APPROVED)
        .group_by(AuditLog.document_id)
        .subquery()
    )
    approved = dict(
        session.execute(
            select(AuditLog.document_id, AuditLog.actor).join(
                latest_approval, AuditLog.id == latest_approval.c.id
            )
        ).all()
    )
    sent: dict[uuid.UUID, str] = {}
    for document_id, released_by in session.execute(
        select(Outbox.document_id, Outbox.released_by)
        .where(Outbox.document_id.in_(ids), Outbox.released_by.is_not(None))
        .order_by(Outbox.created_at)
    ):
        if released_by:
            sent[document_id] = released_by  # the latest send wins
    return {
        i: Who(
            approved_by=_name(approved[i], names) if i in approved else None,
            sent_by=_name(sent[i], names) if i in sent else None,
        )
        for i in ids
        if i in approved or i in sent
    }


def _events(rows: list[AuditLog], names: dict[str, str]) -> list[Entry]:
    entries: list[Entry] = []
    reading: AuditLog | None = None  # the last row of a run of reading steps
    for row in rows:
        if _is_reading(row):
            reading = row
            continue
        if reading is not None:
            entries.append(Entry(reading.created_at, Event.READ, None))
            reading = None
        entry = _event(row, names)
        if entry is not None:
            entries.append(entry)
    if reading is not None:
        entries.append(Entry(reading.created_at, Event.READ, None))
    return entries


def _is_reading(row: AuditLog) -> bool:
    """Clearbook's own reading steps, up to the document reaching the review."""
    if not row.actor.startswith(SYSTEM):
        return False
    reached_review = row.from_status is S.VERIFIED and row.to_status is S.IN_REVIEW
    return row.to_status in READING or reached_review


def _event(row: AuditLog, names: dict[str, str]) -> Entry | None:
    """One status change as an event; None = part of another event (shown with it)."""
    person = not row.actor.startswith(SYSTEM)
    by = _name(row.actor, names) if person else None
    to, came_from, reason = row.to_status, row.from_status, row.reason

    def entry(event: Event, **extra: Any) -> Entry:
        return Entry(row.created_at, event, by, reason, **extra)

    if to is S.POSTING or (to is S.IN_REVIEW and came_from is S.POST_ERROR):
        return None  # shown as "sent" and "posted" / "could not send"
    if person and to in (S.CAPTURED, S.READ):
        return entry(Event.READ_AGAIN)
    if to is S.FAILED:
        return entry(Event.READ_FAILED)
    if to is S.NON_POSTABLE:
        return entry(Event.PARKED)
    if to is S.APPROVED:
        return entry(Event.APPROVED)
    if to is S.POSTED:
        return entry(Event.POSTED, arrived_as=(row.details or {}).get("arrived_as"))
    if to is S.POST_ERROR:
        return entry(Event.SENT_BACK if person else Event.SEND_FAILED)
    if to is S.REJECTED:
        return entry(Event.REJECTED)
    if to is S.IN_REVIEW:
        return entry({
            S.APPROVED: Event.APPROVAL_UNDONE,
            S.NON_POSTABLE: Event.UNPARKED,
            S.POSTED: Event.DELETED_THERE,
            S.REJECTED: Event.BROUGHT_BACK,
        }.get(came_from, Event.OTHER))  # fmt: skip
    return entry(Event.OTHER)


def _names(session: Session) -> dict[str, str]:
    """Every Workbench user, address -> name (one query; a handful of rows)."""
    return {email.lower(): name for email, name in session.execute(select(User.email, User.name))}


def _name(actor: str, names: dict[str, str]) -> str:
    return names.get(actor.lower(), actor)
