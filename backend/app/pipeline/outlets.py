"""The outlet (branch, shop) a document is recorded against (decision 108), chosen by our code or
the accountant, never asked of the model (rule 7).

Only a company with two or more active outlets chooses one: with none or one, nothing is chosen
and nothing is sent (the accounting system records it against its main one, as before). The first
that applies wins:

1. The accountant's own choice for the document (`verified_fields`): never chosen again.
2. The outlet chosen for the run the document came in with.

None: a choice to make (decision 111), so the accountant picks one before approving. A choice
that is no longer one of the company's active outlets (closed in the accounting system): an
error.
"""

from sqlalchemy import select
from sqlalchemy.orm import Session

from app.domain.enums import AccountingProvider
from app.domain.invoice import Invoice
from app.models import Outlet
from app.pipeline.verify.issues import Issue, Severity

FIELD = "outlet"
CHOOSES = 2  # this many active outlets or more: each document names one


def load_outlets(
    session: Session, *, client_id: str, provider: AccountingProvider
) -> dict[str, str]:
    """The company's active outlets, external ID -> name, the main one first, then by name."""
    rows = session.scalars(
        select(Outlet)
        .where(
            Outlet.client_id == client_id,
            Outlet.provider == provider,
            Outlet.is_active.is_(True),
        )
        .order_by(Outlet.is_primary.desc(), Outlet.name)
    )
    return {row.external_id: row.name for row in rows}


class OutletError(Exception):
    """The outlet asked for is not one of the company's active outlets."""


def outlet_for_run(
    session: Session, *, client_id: str, provider: AccountingProvider, outlet: str | None
) -> str | None:
    """The outlet a new run's documents belong to, checked; None = chosen on each document."""
    if outlet is None:
        return None
    if outlet not in load_outlets(session, client_id=client_id, provider=provider):
        raise OutletError("this outlet is not one of the company's outlets: sync and choose again")
    return outlet


def choose_outlet(
    invoice: Invoice,
    outlets: dict[str, str],
    *,
    run_outlet: str | None,
    verified: frozenset[str],
) -> tuple[Invoice, list[Issue]]:
    """The invoice with its outlet, and the error when there is none to send."""
    if len(outlets) < CHOOSES:
        return invoice.model_copy(update={FIELD: None}), []
    if FIELD in verified and invoice.outlet is not None:
        if invoice.outlet in outlets:
            return invoice, []
        return invoice, [
            Issue(
                "outlet_invalid",
                Severity.ERROR,
                FIELD,
                "Outlet: this outlet is closed in the accounting system. Sync the master data "
                "and choose the outlet again.",
            )
        ]
    chosen = run_outlet if run_outlet in outlets else None
    invoice = invoice.model_copy(update={FIELD: chosen})
    if chosen is not None:
        return invoice, []
    return invoice, [
        Issue("outlet_missing", Severity.CHOICE, FIELD,
              "Outlet: choose the branch this document belongs to.")
    ]  # fmt: skip
