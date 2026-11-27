"""Approve (task 4.8): the last step of review, the first of posting.

    re-check (no model) -> any error: refused, nothing changes
    -> IN_REVIEW -> APPROVED  +  outbox row  +  corrections
       all in the caller's one transaction (rule 11)

Decision 98: the outbox row is PENDING (sent straight away) or HELD until someone presses Send,
as the client is set. A held approval can be undone (back to review, its row removed: it was
never sent). Releasing it (Send, or approval when sent straight away) is what teaches the
supplier mapping, so an approval taken back teaches nothing.

Only the Celery posting worker (Phase 5) reads the outbox and calls the accounting system; the
database lets only APPROVED documents move to POSTING (decision 19). Warnings do not block: the
accountant has seen them.

Supplier mapping (architecture §9, source 1): a document whose lines all use one account (and one
VAT type) teaches that the supplier is coded so. The same choice again counts one more consistent
approval; a different one starts over at one. Coding trusts a mapping after
`coding_min_consistent_approvals` (default 3). Documents with mixed accounts teach nothing, and a
document released again (sent back, or deleted there and sent again) does not count twice.
"""

import uuid
from collections.abc import Sequence
from datetime import UTC, date, datetime

from sqlalchemy import exists, select
from sqlalchemy.orm import Session

from app.adapters.storage import Storage
from app.core.config import Settings
from app.domain.enums import DocumentStatus, ExpensesSentAs, LineGrouping, SendMode, TaxType
from app.domain.invoice import Invoice
from app.domain.state_machine import transition
from app.models import Client, Document, Outbox, OutboxStatus, VendorMapping
from app.pipeline.payment import EXPENSE, PURCHASES
from app.pipeline.verify.step import expense_sending, recheck_document, working_copy
from app.services.corrections import sync_corrections
from app.services.review import NotEditableError, ReviewError


class ApprovalBlockedError(ReviewError):
    """The re-check found errors, or choices still to make (decision 111): approve after."""

    def __init__(self, errors: int, choices: int = 0) -> None:
        super().__init__(
            f"{errors} error{'s' if errors != 1 else ''} must be fixed before approval"
            if errors
            else f"{choices} choice{'s' if choices != 1 else ''} to make before approval"
        )
        self.errors = errors
        self.choices = choices


class NotHeldError(ReviewError):
    """Only an approval still waiting for Send can be undone or sent."""


class ListChangedError(ReviewError):
    """Send all: more or fewer approvals wait now than the person saw."""


MAX_SEND = 200  # documents released by one Send


def approve_document(
    session: Session,
    storage: Storage,
    document: Document,
    *,
    settings: Settings,
    today: date,
    actor: str,
) -> Outbox:
    """Runs in the caller's transaction; the caller commits (or rolls back on an error).
    `actor`: who approves (the user's email)."""
    if document.status is not DocumentStatus.IN_REVIEW:
        raise NotEditableError(document.status)
    assessment = recheck_document(session, storage, document, settings=settings, today=today)
    invoice = working_copy(document)
    if assessment.errors or assessment.choices or invoice is None:
        blocked = assessment.errors or (0 if assessment.choices else 1)
        raise ApprovalBlockedError(blocked, assessment.choices)

    sync_corrections(session, document, corrected_by=actor)
    summary = {"queue": assessment.queue.value, "warnings": assessment.warnings}
    transition(session, document, DocumentStatus.APPROVED, actor=actor, details=summary)
    document.failure_reason = None  # an earlier "not sent" reason is now answered
    grouping, send_mode = session.execute(
        select(Client.line_grouping, Client.send_mode).where(Client.client_id == document.client_id)
    ).one()
    as_expenses, _ = expense_sending(session, document.client_id)
    sent_as = (
        ExpensesSentAs.EXPENSE
        if as_expenses and invoice.document_type is EXPENSE
        else ExpensesSentAs.BILL
    )  # decision 89: as it was checked; every retry sends it the same way
    outbox = Outbox(client_id=document.client_id, document_id=document.id,
                    line_grouping=grouping or LineGrouping.BY_ITEM, sent_as=sent_as,
                    status=OutboxStatus.HELD)  # fmt: skip
    session.add(outbox)
    session.flush()
    if send_mode is not SendMode.ON_SEND:
        _release(session, outbox, document, settings=settings, actor=actor)
    return outbox


def release(
    session: Session,
    *,
    client_id: str,
    document_ids: Sequence[uuid.UUID],
    settings: Settings,
    actor: str,
) -> list[Outbox]:
    """Send (decision 98): exactly these documents of this client, if their approval still waits
    for it; any other (sent already, undone, another client's) is left as it is. Rows are
    locked, so two people pressing Send release each document once. The caller commits, then
    asks the worker to send them."""
    if len(document_ids) > MAX_SEND:
        raise ReviewError(f"send at most {MAX_SEND} documents at a time")
    rows = session.scalars(
        select(Outbox)
        .where(
            Outbox.client_id == client_id,
            Outbox.document_id.in_(document_ids),
            Outbox.status == OutboxStatus.HELD,
        )
        .order_by(Outbox.created_at)
        .with_for_update(skip_locked=True)
    ).all()
    _release_rows(session, rows, settings=settings, actor=actor)
    return list(rows)


def release_all(
    session: Session, *, client_id: str, expected: int, settings: Settings, actor: str
) -> list[Outbox]:
    """Send all (decision 98): every approval of this client waiting for Send, when they are the
    `expected` number the person saw; otherwise nothing is sent, so nobody sends a document
    approved by someone else since. The caller commits, then asks the worker to send them."""
    rows = session.scalars(
        select(Outbox)
        .where(Outbox.client_id == client_id, Outbox.status == OutboxStatus.HELD)
        .order_by(Outbox.created_at)
        .with_for_update()
    ).all()
    if len(rows) != expected:
        raise ListChangedError(
            f"{len(rows)} approved documents wait for Send now, not {expected}: check the list "
            "again, then send"
        )
    _release_rows(session, rows, settings=settings, actor=actor)
    return list(rows)


def _release_rows(
    session: Session, rows: Sequence[Outbox], *, settings: Settings, actor: str
) -> None:
    for outbox in rows:
        document = session.get_one(Document, outbox.document_id)
        _release(session, outbox, document, settings=settings, actor=actor)


def undo_approval(session: Session, document: Document, *, actor: str) -> None:
    """Back to review before it was sent (decision 98): its held row is removed, nothing was
    sent and nothing was learned. The caller locked the document and commits."""
    outbox = session.scalars(
        select(Outbox)
        .where(Outbox.document_id == document.id, Outbox.status == OutboxStatus.HELD)
        .with_for_update()
    ).first()
    if document.status is not DocumentStatus.APPROVED or outbox is None:
        raise NotHeldError(
            "only an approval still waiting for Send can be undone: once sent, it is in the "
            "accounting system"
        )
    session.delete(outbox)
    transition(session, document, DocumentStatus.IN_REVIEW, actor=actor,
               reason="approval undone before sending")  # fmt: skip
    session.flush()


def _release(
    session: Session, outbox: Outbox, document: Document, *, settings: Settings, actor: str
) -> None:
    """HELD -> PENDING, and what the approval teaches (once per document)."""
    released_before = session.scalar(
        select(exists().where(Outbox.document_id == document.id, Outbox.id != outbox.id))
    )  # sent back, or deleted in the accounting system and sent again (decision 76)
    outbox.status = OutboxStatus.PENDING
    outbox.released_by, outbox.released_at = actor, datetime.now(UTC)
    invoice = working_copy(document)
    if not released_before and invoice is not None:  # one document teaches once
        _learn_supplier_coding(session, document, invoice)
        trusted_after = settings.coding_min_consistent_approvals
        _learn_supplier_payment(session, document, invoice, trusted_after)
        _learn_paid_through(session, document, invoice)
    session.flush()


def _learn_supplier_coding(session: Session, document: Document, invoice: Invoice) -> None:
    accounts = {line.account_code for line in invoice.lines}
    tax_types = {line.tax_type for line in invoice.lines}
    if document.vendor_key is None or len(accounts) != 1 or len(tax_types) != 1:
        return
    (account,), (tax_type,) = accounts, tax_types
    if account is None:
        return
    mapping = _mapping(session, document)
    if _same_choice(mapping, account, tax_type):
        mapping.consistent_approvals += 1
    else:
        mapping.account_code, mapping.tax_type, mapping.consistent_approvals = account, tax_type, 1
    mapping.last_approved_at = datetime.now(UTC)


def _learn_supplier_payment(
    session: Session, document: Document, invoice: Invoice, trusted_after: int
) -> None:
    """Bill or expense for this supplier (decision 88). The accountant's own choice counts at
    once; the type chosen by the checks after two approvals in a row, like its coding."""
    kind = invoice.document_type
    if document.vendor_key is None or kind not in PURCHASES:
        return
    mapping = _mapping(session, document)
    chosen = "document_type" in (document.verified_fields or ())
    if mapping.payment_type is kind and mapping.payment_approvals > 0:
        mapping.payment_approvals += 1
    else:
        mapping.payment_type, mapping.payment_approvals = kind, 1
    if chosen:
        mapping.payment_approvals = max(mapping.payment_approvals, trusted_after)
    mapping.last_approved_at = datetime.now(UTC)


def _learn_paid_through(session: Session, document: Document, invoice: Invoice) -> None:
    """The account this supplier's expense was paid through (decision 89): the next one starts
    from it. An approved choice is the accountant's, so it counts at once."""
    if document.vendor_key is None or invoice.document_type is not EXPENSE:
        return
    if invoice.paid_through is not None:
        _mapping(session, document).paid_through = invoice.paid_through


def _mapping(session: Session, document: Document) -> VendorMapping:
    mapping = session.scalars(
        select(VendorMapping).where(
            VendorMapping.client_id == document.client_id,
            VendorMapping.vendor_key == document.vendor_key,
        )
    ).first()
    if mapping is None:
        # The column defaults only apply on insert: count from 0 here, before the first save.
        mapping = VendorMapping(
            client_id=document.client_id,
            vendor_key=document.vendor_key,
            consistent_approvals=0,
            payment_approvals=0,
        )
        session.add(mapping)
    return mapping


def _same_choice(mapping: VendorMapping, account: str, tax_type: TaxType | None) -> bool:
    return (
        mapping.consistent_approvals > 0
        and mapping.account_code == account
        and mapping.tax_type == tax_type
    )
