"""AccountingSystem port: what the core needs from any accounting system, in canonical types.

Grows only as adapters need it: master data (task 1.5), posting bills (tasks 5.1, 5.5), and
connecting by OAuth 2.0 (task 5.3). Every provider (Xero, later Zoho, ...) implements these in
its own folder and is listed once in `registry.py` (decision 43); nothing outside its folder
names it.
"""

from collections.abc import Callable, Mapping, MutableMapping, Sequence
from dataclasses import dataclass, field
from datetime import date, datetime
from decimal import Decimal
from enum import StrEnum
from typing import Any, Protocol

from app.domain.enums import AccountClass, AccountingProvider, AmountType, TaxType

# In `LedgerAccountRecord.raw`: the provider gives this account no code (Zoho's are optional), so
# `code` holds its ID instead: still what lines reference and what is sent, never shown.
CODE_IS_REFERENCE = "code_is_reference"
# In `LedgerAccountRecord.raw`: the provider refuses this account on a bill line (cash, bank,
# receivables, payables, tax accounts), so it is never offered for coding. When a provider
# states it for every account (Zoho: tested type by type, decision 112), its answer is final:
# False lets any class on a line (a provision, a liability). Absent: expense and asset only.
NOT_FOR_LINES = "not_for_lines"
# In `LedgerAccountRecord.raw`: the group the provider's own screens list this account under
# ("Other Current Liability"), and that group's place in its list, for the account picker.
LINE_GROUP = "line_group"
LINE_GROUP_ORDER = "line_group_order"
# In `LedgerAccountRecord.raw`: an expense may be paid through this account (decision 89); the
# value is its group as the provider's own list shows it ("Cash", "Bank", "Equity"). Absent:
# not a payment account.
PAYS = "pays"


@dataclass(frozen=True, slots=True)
class LedgerAccountRecord:
    external_id: str
    code: str | None
    name: str
    account_class: AccountClass
    default_tax_code: str | None = None
    is_active: bool = True
    raw: Mapping[str, Any] = field(default_factory=dict)


@dataclass(frozen=True, slots=True)
class TaxRateRecord:
    external_id: str
    code: str
    name: str
    rate: Decimal | None = None
    tax_type: TaxType | None = None  # None = not mapped; coding cannot use it
    is_active: bool = True
    raw: Mapping[str, Any] = field(default_factory=dict)


@dataclass(frozen=True, slots=True)
class ContactRecord:
    external_id: str
    name: str
    tax_number: str | None = None
    is_supplier: bool = False
    is_active: bool = True
    raw: Mapping[str, Any] = field(default_factory=dict)


@dataclass(frozen=True, slots=True)
class OutletRecord:
    """A branch or shop of the business that documents are recorded against (decision 108):
    Zoho's Locations. A business without branches has one (its primary)."""

    external_id: str
    name: str
    is_primary: bool = False
    is_active: bool = True
    raw: Mapping[str, Any] = field(default_factory=dict)


@dataclass(frozen=True, slots=True)
class MasterData:
    """None = not supplied, leave existing rows alone. An empty list = supplied with no rows."""

    accounts: Sequence[LedgerAccountRecord] | None = None
    tax_rates: Sequence[TaxRateRecord] | None = None
    contacts: Sequence[ContactRecord] | None = None
    # The provider's short reference for the organisation, for links into its own screens
    # (decision 70); None = not known, links open whichever organisation is signed in.
    organisation_ref: str | None = None
    # None: the system has no outlets, or did not say (an outlet is never made inactive then).
    outlets: Sequence[OutletRecord] | None = None


class MasterDataError(Exception):
    """Master data was rejected. `problems` lists every issue found, not just the first."""

    def __init__(self, problems: Sequence[str]) -> None:
        super().__init__(f"{len(problems)} problem(s) in master data")
        self.problems = list(problems)


class AccountingSystemError(Exception):
    """The accounting system refused a request or could not be reached. The message says why,
    in words for the accountant; never a token or document contents."""


class AccountingSystem(Protocol):
    @property
    def provider(self) -> AccountingProvider: ...

    def fetch_master_data(self) -> MasterData: ...  # raises AccountingSystemError


# --- Posting (tasks 5.1, 5.5) ---------------------------------------------------------------


@dataclass(frozen=True, slots=True)
class PostingLine:
    description: str | None
    quantity: Decimal
    unit_amount: Decimal
    account_code: str
    tax_code: str  # the client's own tax rate code (master data), already checked
    item_code: str | None = None  # the printed barcode: which product it is (decision 82)


@dataclass(frozen=True, slots=True)
class Attachment:
    """The original file, attached to the posted document (decision 41)."""

    file_name: str
    mime_type: str
    content: bytes = field(repr=False)


@dataclass(frozen=True, slots=True)
class PostingBill:
    """An approved supplier bill, checked against the client's master data."""

    supplier_name: str
    supplier_tax_number: str | None
    supplier_external_id: str | None  # the matched contact in the accounting system, if any
    invoice_number: str | None
    invoice_date: date | None
    due_date: date | None
    currency: str | None
    amount_type: AmountType
    lines: Sequence[PostingLine]
    note: str  # history note: who created and approved it
    attachment: Attachment | None = None
    location: str | None = None  # the outlet's ID in the system (decision 108); None = its main


@dataclass(frozen=True, slots=True)
class PostingExpense:
    """An approved expense (paid when bought), sent as an expense paid through an account
    (decision 89), checked against the client's master data. Final there once created."""

    supplier_name: str | None  # None = no supplier on it (the system takes it without one)
    supplier_tax_number: str | None
    supplier_external_id: str | None
    reference: str | None  # the number printed on it, if any
    expense_date: date
    amount_type: AmountType
    lines: Sequence[PostingLine]
    paid_through: str  # the code of the account it was paid from
    vat: Decimal  # as printed: the system must work out exactly this, or it is not sent
    note: str  # who created and approved it
    attachment: Attachment | None = None
    currency: str | None = None  # as printed; None = not printed (the organisation's own)
    location: str | None = None  # the outlet's ID in the system (decision 108); None = its main


class Arrival(StrEnum):
    """How a sent document arrived in the accounting system (decision 114): what someone there
    still has to do with it."""

    DRAFT = "draft"  # someone there checks it and makes it final (Zoho: Mark as Open)
    AWAITING_APPROVAL = "awaiting_approval"  # an approver there approves it
    FINAL = "final"  # in the books at once: nothing stops it there


@dataclass(frozen=True, slots=True)
class Posted:
    external_id: str
    total: Decimal | None  # as the accounting system computed it
    contact_external_id: str | None  # None: sent without a supplier (an expense may be)
    contact_created: bool
    due_date_from: str = "document"  # or the payment terms it was set from (decision 40)
    attached: bool = False  # the original file is on the posted document (decision 41)
    arrived_as: Arrival | None = None  # None: the system did not say (decision 114)


class PostingRefused(Exception):  # noqa: N818 - a business outcome, not a program error
    """The accounting system will not take this document as it is: back to review, with the
    reason. Never retried as it is."""


class PostingUnavailable(Exception):  # noqa: N818
    """Temporary (rate limit, timeout, server down): try again later."""

    def __init__(self, message: str, retry_after: int | None = None) -> None:
        super().__init__(message)
        self.retry_after = retry_after


class PostingAccessDenied(PostingUnavailable):
    """The accounting system refused the access token (decision 68). `reconnect`: only signing
    in again can fix it (a permission missing, the organisation's access removed); otherwise the
    access is renewed and the document tried again."""

    def __init__(self, message: str, *, reconnect: bool) -> None:
        super().__init__(message)
        self.reconnect = reconnect


# Set in `progress` and saved right before the create request (decision 69): from then on the
# document may exist in the accounting system, so only a retry with the same key is safe.
CREATE_SENT = "create_sent"


class PostingSystem(Protocol):
    """Posts approved documents. `progress` holds each finished sub-step's result; `save` stores
    it at once, so a crash resumes from the failed sub-step (architecture §12). `key` is sent as
    the idempotency key: a repeat never creates a second document. `progress[CREATE_SENT]` is
    set and saved before the request that creates the document."""

    def post_bill(
        self,
        bill: PostingBill,
        *,
        key: str,
        progress: MutableMapping[str, Any],
        save: Callable[[str], None],
    ) -> Posted: ...

    def post_expense(
        self,
        expense: PostingExpense,
        *,
        key: str,
        progress: MutableMapping[str, Any],
        save: Callable[[str], None],
    ) -> Posted:
        """Decision 89: only for a system whose registry entry takes expenses."""
        ...

    def is_deleted(self, external_id: str, *, expense: bool = False) -> bool:
        """The posted document is gone there: deleted or voided (decision 76). `expense`: it
        was sent as an expense. Raises PostingUnavailable or PostingAccessDenied when the
        system cannot be asked now."""
        ...


class ConnectedSystem(AccountingSystem, PostingSystem, Protocol):
    """One connected organisation of a provider: master data in, documents out."""


# --- Connecting (task 5.3) -------------------------------------------------------------------


@dataclass(frozen=True, slots=True)
class Tokens:
    access_token: str
    refresh_token: str
    expires_at: datetime
    scopes: str
    approval_id: str | None  # which sign-in approval these tokens came from, if the provider says
    # Where the organisation's data lives, for providers with several data centres (Zoho: "com",
    # "eu", "ae", ...); None = one place only (Xero). Kept with the connection, passed back below.
    region: str | None = None


@dataclass(frozen=True, slots=True)
class Organisation:
    """One organisation the user allowed access to, in the provider's sign-in."""

    connection_id: str | None  # needed to disconnect, if the provider has one
    organisation_id: str  # sent with every API call
    name: str
    approval_id: str | None


class ConnectorError(Exception):
    """The provider refused the sign-in or could not be reached. Never carries a token."""


class AccessRevoked(ConnectorError):  # noqa: N818 - a state of the connection, not a bug
    """The provider says the stored access is no longer valid (revoked, expired from disuse, the
    app removed): only signing in again fixes it. Any other ConnectorError may pass by itself."""


class Connector(Protocol):
    """OAuth 2.0 authorisation code flow against one provider."""

    def configured(self) -> bool: ...  # the app keys are in .env

    def authorize_url(self, state: str) -> str: ...

    # `returned`: every parameter the provider sent back with the code (Zoho names its data
    # centre there); a provider that needs none ignores it.
    def exchange(self, code: str, returned: Mapping[str, str] | None = None) -> Tokens: ...

    def refresh(self, refresh_token: str, region: str | None = None) -> Tokens: ...

    def organisations(self, access_token: str, region: str | None = None) -> list[Organisation]: ...

    # The provider removes the access: by its connection (Xero) or by revoking the refresh token.
    def disconnect(
        self,
        access_token: str,
        connection_id: str | None,
        *,
        refresh_token: str = "",
        region: str | None = None,
    ) -> None: ...
