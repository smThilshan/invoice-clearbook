"""Zoho Books master data in neutral records (decision 74): accounts, taxes, vendors, locations.

- Accounts: Zoho's account code is optional (none in a new organisation); an account without one
  is referenced by its Zoho ID, which is never shown (`CODE_IS_REFERENCE`).
- Lines (bills and expenses) take what Zoho accepts, tested type by type in Missan Test on
  2026-11-27 (decision 112): expense, cost of goods sold, asset and liability accounts (the
  provisions accountants book against). Zoho refuses bank, cash, receivable, payable, equity and
  payment clearing ("Involved account types are not applicable"), stock without an item, income
  on an expense, and 7 of its own system accounts (the VAT and excise control accounts and two
  adjustment accounts; its other system accounts, such as Cost of Goods Sold or Advance Tax, it
  takes). Those, and income (never a purchase here), are marked `NOT_FOR_LINES`. Each account
  carries the group Zoho lists it under.
- Expenses are paid through cash, bank, card, current asset or liability and equity accounts,
  never a VAT or tax account (Zoho refuses Input VAT; tested 2026-11-09): marked `PAYS` with the
  group Zoho's "Paid Through" list shows them under (decision 89).
- Taxes: one per rate, mapped by name and percentage. Zoho has no "no tax" rate: a line without
  VAT is sent without a tax, so a fixed `NO_VAT` code stands for it.
- Locations are the outlets (decision 108). An organisation that never turned Locations on still
  lists one, its primary ("Head Office"). If Zoho refuses the list (a plan without it), no outlets
  are given and the ones already synced are left as they are.
- Vendors: the list carries no TRN (only each vendor's own record does, one call each); the
  vendor is found by TRN when a bill is sent.
"""

import re
from decimal import Decimal, InvalidOperation
from typing import Any

from app.adapters.accounting.base import (
    CODE_IS_REFERENCE,
    LINE_GROUP,
    LINE_GROUP_ORDER,
    NOT_FOR_LINES,
    PAYS,
    ContactRecord,
    LedgerAccountRecord,
    MasterData,
    OutletRecord,
    TaxRateRecord,
)
from app.adapters.accounting.zoho.client import ZohoApiError, ZohoClient
from app.domain.enums import AccountClass, TaxType

NO_VAT = "NO_VAT"  # no tax on the line: Zoho is sent none
FIVE = Decimal(5)
# Zoho's account types (chart of accounts API) by class; any other type is an asset.
_CLASSES = {
    AccountClass.EXPENSE: {"expense", "cost_of_goods_sold", "other_expense"},
    AccountClass.REVENUE: {"income", "other_income"},
    AccountClass.EQUITY: {"equity"},
    AccountClass.LIABILITY: {
        "other_current_liability", "current_liability", "credit_card", "long_term_liability",
        "other_liability", "accounts_payable", "output_tax", "overseas_tax_payable",
        "non_current_liability", "loans_and_borrowing",
    },
}  # fmt: skip
# The account types a line (bill or expense) may use, in the order and with the names Zoho's
# own account list groups them under. Tested in Missan Test, 2026-11-27 (decision 112); types
# not seen there are left out until tested.
LINE_GROUPS = {
    "expense": "Expense", "cost_of_goods_sold": "Cost Of Goods Sold",
    "other_expense": "Other Expense", "other_current_asset": "Other Current Asset",
    "fixed_asset": "Fixed Asset", "other_asset": "Other Asset",
    "intangible_asset": "Intangible Asset", "non_current_asset": "Non Current Asset",
    "other_current_liability": "Other Current Liability", "other_liability": "Other Liability",
}  # fmt: skip
BILL_LINE_TYPES = frozenset(LINE_GROUPS)
# Zoho's system accounts it refuses on any line although their type is allowed (tested one by
# one in Missan Test, 2026-11-27): the VAT and excise control accounts, by Zoho's fixed name
# for them (`placeholder`), and every system account of these types ("Exchange Gain or Loss",
# "Dimension Adjustments": a real organisation gives them no fixed name).
REFUSED_ON_LINES = frozenset({
    "gl_input_vat", "gl_input_excise_tax", "gl_output_vat", "gl_output_excise_tax",
    "gl_vat_payable", "gl_exchange_gain_or_loss", "gl_dimension_adjustments",
})  # fmt: skip
SYSTEM_REFUSED_TYPES = frozenset({"other_expense", "other_liability"})
# The account types an expense may be paid through, with the group Zoho's list shows.
PAID_THROUGH_GROUPS = {
    "cash": "Cash", "bank": "Bank", "credit_card": "Credit Card",
    "other_current_asset": "Other Current Asset",
    "other_current_liability": "Other Current Liability", "equity": "Equity",
}  # fmt: skip
# Zoho's system tax accounts ("gl_input_vat", "gl_vat_payable", ...) are never paid through.
_TAX_ACCOUNT = re.compile(r"vat|tax", re.IGNORECASE)


def fetch_master_data(zoho: ZohoClient, organisation_ref: str) -> MasterData:
    accounts = zoho.pages("chartofaccounts", "chartofaccounts", filter_by="AccountType.All")
    taxes = zoho.get("settings/taxes").get("taxes") or []
    vendors = zoho.pages("contacts", "contacts", contact_type="vendor")
    return MasterData(
        accounts=[_account(a) for a in accounts],
        tax_rates=[_tax_rate(t) for t in taxes] + [_no_vat()],
        contacts=[_contact(c) for c in vendors],
        outlets=_outlets(zoho),
        organisation_ref=organisation_ref,
    )


def _outlets(zoho: ZohoClient) -> list[OutletRecord] | None:
    try:
        locations = zoho.get("locations").get("locations") or []
    except ZohoApiError as exc:
        if exc.temporary:  # access, limits, Zoho down: the whole sync waits, as for the rest
            raise
        return None
    return [_outlet(location) for location in locations]


def _outlet(location: dict[str, Any]) -> OutletRecord:
    return OutletRecord(
        external_id=str(location["location_id"]),
        name=location.get("location_name") or str(location["location_id"]),
        is_primary=bool(location.get("is_primary_location")),
        is_active=bool(location.get("is_location_active", True)),
        raw={"type": location.get("type"), "parent": location.get("parent_location_id") or None},
    )


def account_class(account_type: str) -> AccountClass:
    found = (cls for cls, types in _CLASSES.items() if account_type in types)
    return next(found, AccountClass.ASSET)


def map_tax(name: str, rate: Decimal | None) -> TaxType | None:
    """Which canonical VAT type a Zoho tax stands for; None = unmapped."""
    label = name.lower()
    if "reverse" in label:
        return TaxType.REVERSE_CHARGE
    if "exempt" in label:
        return TaxType.EXEMPT
    if "zero" in label or rate == 0:
        return TaxType.ZERO
    if rate == FIVE:
        return TaxType.STANDARD_5
    return None


def _account(a: dict[str, Any]) -> LedgerAccountRecord:
    code = (a.get("account_code") or "").strip()
    return LedgerAccountRecord(
        external_id=str(a["account_id"]),
        code=code or str(a["account_id"]),
        name=a.get("account_name") or "",
        account_class=account_class(a.get("account_type") or ""),
        is_active=bool(a.get("is_active", True)),
        raw={
            "account_type": a.get("account_type"),
            CODE_IS_REFERENCE: not code,
            NOT_FOR_LINES: not for_lines(a),
            LINE_GROUP: LINE_GROUPS.get(a.get("account_type") or ""),
            LINE_GROUP_ORDER: list(LINE_GROUPS).index(a["account_type"]) if for_lines(a) else None,
            PAYS: _paid_through_group(a),
        },
    )


def for_lines(a: dict[str, Any]) -> bool:
    """Zoho takes this account on a bill or expense line: a line type, and not one of the system
    accounts it refuses ("VAT Payable", "Input VAT", ...)."""
    refused = bool(a.get("is_system_account")) and (
        a.get("placeholder") in REFUSED_ON_LINES or a.get("account_type") in SYSTEM_REFUSED_TYPES
    )
    return a.get("account_type") in BILL_LINE_TYPES and not refused


def _paid_through_group(a: dict[str, Any]) -> str | None:
    if _TAX_ACCOUNT.search(a.get("placeholder") or ""):
        return None
    return PAID_THROUGH_GROUPS.get(a.get("account_type") or "")


def _tax_rate(t: dict[str, Any]) -> TaxRateRecord:
    rate = _decimal(t.get("tax_percentage"))
    single = t.get("tax_type", "tax") == "tax"  # groups and compound taxes are not mapped
    return TaxRateRecord(
        external_id=str(t["tax_id"]),
        code=str(t["tax_id"]),
        name=t.get("tax_name") or str(t["tax_id"]),
        rate=rate,
        tax_type=map_tax(t.get("tax_name") or "", rate) if single else None,
        is_active=not t.get("is_inactive", False),
        raw={"tax_type": t.get("tax_type"), "tax_specific_type": t.get("tax_specific_type")},
    )


def _no_vat() -> TaxRateRecord:
    return TaxRateRecord(
        external_id=NO_VAT, code=NO_VAT, name="No VAT", rate=Decimal(0), tax_type=TaxType.NONE
    )


def _contact(c: dict[str, Any]) -> ContactRecord:
    return ContactRecord(
        external_id=str(c["contact_id"]),
        name=c.get("contact_name") or "",
        tax_number=c.get("tax_reg_no") or None,  # absent from the list; kept if Zoho adds it
        is_supplier=True,
        is_active=c.get("status", "active") == "active",
    )


def _decimal(value: object) -> Decimal | None:
    try:
        return Decimal(str(value)) if value is not None else None
    except InvalidOperation:
        return None
