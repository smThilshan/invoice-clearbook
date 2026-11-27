"""A client's accounting system (tasks 5.1, 5.3, 5.4; decision 43): connect, status, sync, send.

The browser follows two addresses per provider, named by its slug in the registry: the
Workbench links to /<slug>/connect (e.g. /xero/connect), the provider's sign-in sends the user
back to /<slug>/callback (the address registered with the provider), and that sends them back
to the Workbench with the outcome. No login yet: the API listens on localhost only.
"""

import logging
import uuid
from collections.abc import Callable
from contextlib import suppress
from dataclasses import asdict
from datetime import datetime
from typing import Annotated, Literal
from urllib.parse import urlencode

from fastapi import APIRouter, Depends, HTTPException, Query, Request, status
from fastapi.responses import RedirectResponse
from pydantic import BaseModel, Field, model_validator
from sqlalchemy import func, select
from sqlalchemy.orm import Session

from app.adapters.accounting.base import MasterDataError
from app.adapters.accounting.registry import PROVIDERS, Registry, by_slug
from app.api.auth import UserDep, require_admin
from app.core.config import Settings, get_settings
from app.core.db import get_session
from app.domain.enums import AccountingProvider, ExpensesSentAs, TaxType
from app.models import Client, LedgerAccount, Outlet
from app.services import approval, posting
from app.services.accounting_connections import (
    AccountingConnectionError,
    ChoiceNeeded,
    cancel,
    choose,
    connected_elsewhere,
    connection_of,
    disconnect,
    finish,
    held,
    return_page,
    start,
)
from app.services.accounting_sync import sync
from app.services.approval import MAX_SEND
from app.services.clients import expenses_blocked, get_client
from app.services.master_data import Counts

logger = logging.getLogger(__name__)
router = APIRouter(tags=["accounting system"])
# The provider sends the browser back here from its own site: our SameSite cookie does not come
# along, so this one route is public; the signed `state` proves the sign-in started here.
callback_router = APIRouter(tags=["accounting system"])

SessionDep = Annotated[Session, Depends(get_session)]
SettingsDep = Annotated[Settings, Depends(get_settings)]


def get_registry() -> Registry:
    """The accounting systems that can be connected (replaced in tests)."""
    return PROVIDERS


RegistryDep = Annotated[Registry, Depends(get_registry)]


class ProviderOut(BaseModel):
    key: AccountingProvider
    name: str  # "Xero"
    configured: bool  # its app keys are in .env
    connect_url: str  # the browser goes here to connect a client (add ?client_id=)


class PostingOut(BaseModel):
    """Where the client's approved documents are (see services/posting.PostingSummary)."""

    ready: int
    retrying: int
    retry_at: datetime | None
    retry_reason: str | None
    not_yet: dict[str, int]  # document type -> count, e.g. {"RECEIPT": 2}
    sent_back: int
    posted: int
    paused: int  # waiting for someone to connect again (decision 68)
    paused_reason: str | None
    failed: int  # gave up: Try again or Send back on the document (decision 69)
    failed_reason: str | None
    held: int  # approved, waiting for someone to press Send (decision 98)


class OutletOut(BaseModel):
    """A branch or shop documents are recorded against (decision 108)."""

    code: str  # what a run or document names it by: the accounting system's own ID
    name: str
    is_primary: bool


class AccountingStatus(BaseModel):
    providers: list[ProviderOut]  # what this client could be connected to
    configured: bool  # at least one provider has its app keys in .env
    connected: bool
    needs_reconnect: bool  # the access was withdrawn: sending is paused until connected again
    reconnect_reason: str | None
    provider: AccountingProvider | None  # the connected one
    provider_name: str | None  # "Xero", for the screen
    organisation: str | None
    connected_at: datetime | None
    bills_where: str | None  # where sent bills are found in the provider's own screens
    expenses_blocked: str | None  # why expenses cannot be sent as expenses; None = they can
    expenses_reconnect: bool  # signing in again would let expenses be sent as expenses
    # Where this client's sent expenses are found; None = its expenses are sent as bills.
    expenses_where: str | None
    master_data_from: str  # the provider once synced, else "MANUAL" (CSV import)
    accounts: int  # active accounts coding can use, from `master_data_from` (decision 79)
    outlets: list[OutletOut]  # active, from `master_data_from`, primary first (decision 108)
    waiting: int  # approved documents not posted yet
    posting: PostingOut


class SyncCounts(BaseModel):
    created: int
    updated: int
    unchanged: int


class TaxMappingOut(BaseModel):
    code: str
    name: str
    tax_type: TaxType | None  # our VAT type; None = not used for purchases


class SyncOut(BaseModel):
    accounts: SyncCounts
    tax_rates: SyncCounts
    contacts: SyncCounts
    outlets: SyncCounts
    deactivated: int
    tax_mapping: list[TaxMappingOut]


@router.get("/{slug}/connect", dependencies=[Depends(require_admin)])
def connect(
    slug: str,
    client_id: str,
    session: SessionDep,
    settings: SettingsDep,
    registry: RegistryDep,
    back: Literal["clients", "run"] = "clients",
) -> RedirectResponse:
    """Start the provider's sign-in for this client; afterwards the user returns to `back`, the
    Workbench page they started from (decision 79)."""
    entry = by_slug(registry, slug)
    if entry is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "unknown accounting system")
    client = get_client(session, client_id)
    if client is None:
        return _back(settings, back, error="organization or business not found")
    try:
        url = start(settings, entry, client, back)
    except AccountingConnectionError as exc:
        return _back(settings, back, client=client_id, error=str(exc))
    return RedirectResponse(url, status.HTTP_307_TEMPORARY_REDIRECT)


def get_enqueue_sweep() -> Callable[[str], object]:
    from app.workers.tasks import send_posting  # imported lazily: the API does not need a worker

    return lambda client_id: send_posting.delay(None, client_id)


@callback_router.get("/{slug}/callback")
def callback(
    slug: str,
    request: Request,
    session: SessionDep,
    settings: SettingsDep,
    registry: RegistryDep,
    enqueue: Annotated[Callable[[str], object], Depends(get_enqueue_sweep)],
    state: str = "",
    code: Annotated[str, Query()] = "",
    error: str | None = None,
) -> RedirectResponse:
    """The provider sends the user back here; they are sent on to the Workbench. Bills that
    waited for this (a paused connection, decision 68) are sent at once."""
    entry = by_slug(registry, slug)
    if entry is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "unknown accounting system")
    back = return_page(settings, state)
    if error or not code:
        return _back(
            settings, back, error=f"{entry.name} sign-in was not completed ({error or 'no code'})"
        )
    try:
        connected = finish(session, settings, registry, state, code, dict(request.query_params))
        session.commit()
    except AccountingConnectionError as exc:
        session.rollback()
        return _back(settings, back, error=str(exc))
    if isinstance(connected, ChoiceNeeded):  # decision 110: an admin chooses the organisation
        return _back(settings, connected.back, client=connected.client_id,
                     choose=connected.reference)  # fmt: skip
    _send_waiting(connected.client_id, enqueue)
    return _back(
        settings,
        connected.back,
        client=connected.client_id,
        connected=connected.organisation,
        system=connected.provider_name,
    )


def _send_waiting(client_id: str, enqueue: Callable[[str], object]) -> None:
    """Bills that waited for this connection (decision 68) are sent at once."""
    try:
        enqueue(client_id)
    except Exception:  # connected and saved: "Send waiting bills" or the worker's start sends them
        logger.warning("client %s: could not ask the worker to send now", client_id)


class OrganisationChoice(BaseModel):
    organisation_id: str
    name: str
    connected_to: list[str]  # other organizations or businesses already connected to it


class HeldSignIn(BaseModel):
    """A sign-in whose login opens several organisations (decision 110)."""

    client_id: str
    client_name: str
    provider_name: str
    organisations: list[OrganisationChoice]
    expires_at: datetime


class ChooseBody(BaseModel):
    organisation_id: str = Field(min_length=1, max_length=64)


class ChosenOut(BaseModel):
    client_id: str
    organisation: str
    provider_name: str


@router.get("/accounting/sign-ins/{reference}", dependencies=[Depends(require_admin)])
def held_sign_in(
    reference: str, session: SessionDep, settings: SettingsDep, registry: RegistryDep
) -> HeldSignIn:
    """The organisations a held sign-in's login opens, to choose the client's from."""
    try:
        pending = held(session, settings, registry, reference)
    except AccountingConnectionError as exc:
        session.commit()  # expired ones were removed
        raise HTTPException(status.HTTP_410_GONE, str(exc)) from exc
    client = _found(session, pending.client_id)
    elsewhere = connected_elsewhere(session, pending.provider, pending.client_id)
    entry = registry[pending.provider]
    session.commit()
    return HeldSignIn(
        client_id=client.client_id,
        client_name=client.name,
        provider_name=entry.name,
        organisations=[
            OrganisationChoice(
                organisation_id=o["organisation_id"],
                name=o["name"],
                connected_to=elsewhere.get(o["organisation_id"], []),
            )
            for o in pending.organisations
        ],
        expires_at=pending.expires_at,
    )


@router.post("/accounting/sign-ins/{reference}/choose", dependencies=[Depends(require_admin)])
def choose_organisation(
    reference: str,
    body: ChooseBody,
    session: SessionDep,
    settings: SettingsDep,
    registry: RegistryDep,
    enqueue: Annotated[Callable[[str], object], Depends(get_enqueue_sweep)],
) -> ChosenOut:
    """Connect the client to the organisation chosen; the held sign-in is used up."""
    try:
        connected = choose(session, settings, registry, reference, body.organisation_id)
        session.commit()
    except AccountingConnectionError as exc:
        session.rollback()
        raise HTTPException(status.HTTP_409_CONFLICT, str(exc)) from exc
    _send_waiting(connected.client_id, enqueue)
    return ChosenOut(client_id=connected.client_id, organisation=connected.organisation,
                     provider_name=connected.provider_name)  # fmt: skip


@router.delete(
    "/accounting/sign-ins/{reference}",
    status_code=status.HTTP_204_NO_CONTENT,
    dependencies=[Depends(require_admin)],
)
def cancel_sign_in(
    reference: str, session: SessionDep, settings: SettingsDep, registry: RegistryDep
) -> None:
    """Throw the held sign-in away; its access is revoked in the accounting system."""
    with suppress(AccountingConnectionError):  # already gone: nothing to cancel
        cancel(session, settings, registry, reference)
    session.commit()


@router.get("/clients/{client_id}/accounting")
def accounting_status(
    client_id: str, session: SessionDep, settings: SettingsDep, registry: RegistryDep
) -> AccountingStatus:
    client = _found(session, client_id)
    connection = connection_of(session, client_id)
    entry = registry.get(connection.provider) if connection else None
    blocked = expenses_blocked(session, registry, client_id)
    as_expenses = client.expenses_sent_as is ExpensesSentAs.EXPENSE and blocked is None
    providers = [
        ProviderOut(
            key=e.provider,
            name=e.name,
            configured=e.connector(settings).configured(),
            connect_url=f"/{e.slug}/connect",
        )
        for e in registry.values()
    ]
    return AccountingStatus(
        providers=providers,
        configured=any(p.configured for p in providers),
        connected=connection is not None,
        needs_reconnect=bool(connection and connection.needs_reconnect),
        reconnect_reason=connection.reconnect_reason if connection else None,
        provider=connection.provider if connection else None,
        provider_name=entry.name if entry else None,
        organisation=connection.tenant_name if connection else None,
        connected_at=connection.created_at if connection else None,
        bills_where=entry.bills_where if entry else None,
        expenses_blocked=blocked,
        # Only the permission is missing: the system takes expenses, this connection may not yet.
        expenses_reconnect=bool(blocked and entry and entry.expense_scope),
        expenses_where=entry.expenses_where if entry and as_expenses else None,
        master_data_from=client.accounting_provider.value,
        accounts=session.scalar(
            select(func.count()).where(
                LedgerAccount.client_id == client_id,
                LedgerAccount.provider == client.accounting_provider,
                LedgerAccount.is_active.is_(True),
            )
        )
        or 0,
        outlets=[
            OutletOut(code=o.external_id, name=o.name, is_primary=o.is_primary)
            for o in session.scalars(
                select(Outlet)
                .where(
                    Outlet.client_id == client_id,
                    Outlet.provider == client.accounting_provider,
                    Outlet.is_active.is_(True),
                )
                .order_by(Outlet.is_primary.desc(), Outlet.name)
            )
        ],
        waiting=posting.waiting(session, client_id),
        posting=PostingOut(**asdict(posting.summary(session, client_id))),
    )


@router.post("/clients/{client_id}/accounting/disconnect", dependencies=[Depends(require_admin)])
def disconnect_accounting(
    client_id: str, session: SessionDep, settings: SettingsDep, registry: RegistryDep
) -> AccountingStatus:
    _found(session, client_id)
    disconnect(session, settings, registry, client_id)
    session.commit()
    return accounting_status(client_id, session, settings, registry)


@router.post("/clients/{client_id}/accounting/sync")
def sync_accounting(
    client_id: str, session: SessionDep, settings: SettingsDep, registry: RegistryDep
) -> SyncOut:
    """Read accounts, tax rates, contacts and outlets from the connected accounting system. All or
    nothing; afterwards coding and checks use its master data. Every user may sync: it only
    reads from the system, and accountants need fresh accounts before a run (decision 71)."""
    client = _found(session, client_id)
    try:
        report = sync(session, settings, registry, client)
    except AccountingConnectionError as exc:
        session.rollback()
        raise HTTPException(status.HTTP_409_CONFLICT, str(exc)) from exc
    except MasterDataError as exc:
        session.rollback()
        raise HTTPException(
            status.HTTP_422_UNPROCESSABLE_CONTENT, {"problems": exc.problems}
        ) from exc
    session.commit()
    return SyncOut(
        accounts=_counts(report.accounts),
        tax_rates=_counts(report.tax_rates),
        contacts=_counts(report.contacts),
        outlets=_counts(report.outlets),
        deactivated=report.deactivated,
        tax_mapping=[
            TaxMappingOut(code=m.code, name=m.name, tax_type=m.tax_type) for m in report.tax_mapping
        ],
    )


class SendBody(BaseModel):
    """These documents, or all of them: `all_waiting` is how many the person saw waiting."""

    document_ids: list[uuid.UUID] | None = Field(default=None, min_length=1, max_length=MAX_SEND)
    all_waiting: int | None = Field(default=None, ge=1)

    @model_validator(mode="after")
    def one_way(self) -> "SendBody":
        if (self.document_ids is None) == (self.all_waiting is None):
            raise ValueError("send either document_ids or all_waiting")
        return self


class SendResult(BaseModel):
    sent: int  # released now, on their way
    not_waiting: int  # sent already, undone, or not this company's: left as they are


@router.post("/clients/{client_id}/accounting/send")
def send_approved(
    client_id: str,
    body: SendBody,
    session: SessionDep,
    settings: SettingsDep,
    registry: RegistryDep,
    user: UserDep,
    enqueue: Annotated[Callable[[str], object], Depends(get_enqueue_sweep)],
) -> SendResult:
    """Send (decision 98): exactly these approved documents, held for Send until now, or all of
    them when as many wait as the person saw, go to the accounting system. 409 unless it is
    connected and synced, or when more or fewer wait than they saw."""
    status_now = accounting_status(client_id, session, settings, registry)
    if status_now.needs_reconnect:
        raise HTTPException(
            status.HTTP_409_CONFLICT, f"connect {status_now.provider_name} again first"
        )
    if not status_now.connected or status_now.master_data_from != status_now.provider:
        raise HTTPException(
            status.HTTP_409_CONFLICT, "connect and sync the accounting system first"
        )
    if body.all_waiting is not None:
        try:
            released = approval.release_all(session, client_id=client_id,
                                            expected=body.all_waiting, settings=settings,
                                            actor=user.email)  # fmt: skip
        except approval.ListChangedError as exc:
            raise HTTPException(status.HTTP_409_CONFLICT, str(exc)) from exc
        wanted = [row.document_id for row in released]
    else:
        wanted = list(dict.fromkeys(body.document_ids or []))
        released = approval.release(session, client_id=client_id, document_ids=wanted,
                                    settings=settings, actor=user.email)  # fmt: skip
    session.commit()
    if released:
        try:
            enqueue(client_id)
        except Exception:  # released and saved: the worker's start-up sweep sends them
            logger.warning("client %s: could not ask the worker to send now", client_id)
    return SendResult(sent=len(released), not_waiting=len(wanted) - len(released))


def _found(session: Session, client_id: str) -> Client:
    client = get_client(session, client_id)
    if client is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "organization or business not found")
    return client


def _counts(counts: Counts) -> SyncCounts:
    return SyncCounts(created=counts.created, updated=counts.updated, unchanged=counts.unchanged)


def _back(settings: Settings, page: str = "clients", **outcome: str) -> RedirectResponse:
    """Back to a Workbench page (only ever one of BACK_PAGES), saying what happened."""
    query = urlencode({key: value for key, value in outcome.items() if value})
    return RedirectResponse(f"{settings.workbench_url}/{page}?{query}", status.HTTP_303_SEE_OTHER)
