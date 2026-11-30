"""Posting a supplier bill to Zoho Books (decision 74), one saved sub-step at a time:

    contact  the matched vendor, else found by TRN or exact name, else created
    checked  not already in Zoho: our reference (a retry finds its own bill), or this vendor's
             bill number (a duplicate goes back to review)
    create_sent  saved right before the create request: the bill may exist from now on
    bill     created as a draft, our outbox key as its reference number
    cleared  the same bill sent again with no reference number (Order Number): our key is not
             left for the accountants (decision 100)
    submitted  submitted for approval: Pending Approval, never final (as rule 13 for Xero);
             an organisation without bill approvals keeps it as a draft
    arrived  its status in Zoho, read once: what someone there still has to do (decision 114)
    attached the original file on the bill; if Zoho will not take it, the bill stays
    noted    a comment: created by automation, who approved it

Never Open by surprise (decision 114): every create and edit says `is_draft`, or Zoho makes the
bill Open at once in an organisation without bill approvals (tested: an edit without it opens a
draft). Zoho's API reference does not list `is_draft` for bills, so the status is read back and
shown, never assumed: if Zoho ever ignores it, the accountant sees at once that it is final.

Zoho has no idempotency key: our key is the reference number from the create until the bill's ID
is saved, and searched before every create, so a crash after the create finds the bill instead of
making a second one. Once the ID is saved no retry searches by the key, so it is cleared. A
sub-step whose result is in `progress` is not done again.
"""

from collections.abc import Callable, MutableMapping
from decimal import Decimal
from typing import Any

from app.adapters.accounting.base import (
    CREATE_SENT,
    Arrival,
    Posted,
    PostingAccessDenied,
    PostingBill,
    PostingRefused,
    PostingUnavailable,
)
from app.adapters.accounting.zoho.client import ZohoApiError, ZohoClient
from app.adapters.accounting.zoho.master_data import NO_VAT
from app.adapters.accounting.zoho.vendors import create_vendor, find_vendor
from app.domain.enums import AmountType

PENDING_APPROVAL = "pending_approval"
DRAFT = "draft"
# Zoho's bill status -> what it means for the accountant; any other status (open, overdue,
# paid, ...) is final there.
ARRIVALS = {DRAFT: Arrival.DRAFT, PENDING_APPROVAL: Arrival.AWAITING_APPROVAL}
FROM_TERMS = "payment terms in Zoho Books"
MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024
ATTACHABLE = {"application/pdf", "image/jpeg", "image/png", "image/gif", "image/bmp"}
NEEDS_NUMBER = (
    "Zoho Books needs a bill number: type the number printed on the receipt (for example a "
    "booking or trip number)"
)


def post_bill(
    zoho: ZohoClient,
    bill: PostingBill,
    *,
    key: str,
    progress: MutableMapping[str, Any],
    save: Callable[[str], None],
) -> Posted:
    if not bill.invoice_number:
        raise PostingRefused(NEEDS_NUMBER)  # the review asks first; this is the safety net
    try:
        if "contact_id" not in progress:
            found = find_vendor(
                zoho, bill.supplier_name, bill.supplier_tax_number, bill.supplier_external_id
            )
            progress["contact_id"] = found or create_vendor(
                zoho, bill.supplier_name, bill.supplier_tax_number
            )
            progress["contact_created"] = found is None
            save("contact")
        if "checked" not in progress:
            ours = _ours(zoho, key)
            if ours:
                progress["bill_id"] = ours  # created by an earlier attempt of this row
            else:
                _refuse_if_already_in_zoho(zoho, bill, progress["contact_id"])
            progress["checked"] = True
            save("checked")
        if "bill_id" not in progress:
            found = _ours(zoho, key) if CREATE_SENT in progress else None
            if found is None:
                progress[CREATE_SENT] = True
                save(CREATE_SENT)
                body = _bill(bill, progress["contact_id"], account_ids(zoho), key)
                found = str(zoho.post("bills", body)["bill"]["bill_id"])
            progress["bill_id"] = found
            save("bill")
        if "cleared" not in progress:
            progress["cleared"] = _clear_key(zoho, bill, progress)
            save("cleared")
        if "submitted" not in progress:
            progress["submitted"] = _submit(zoho, progress["bill_id"])
            save("submitted")
        if "arrived" not in progress:  # read once: a later retry never sees the accountant's Open
            bill_now = zoho.get(f"bills/{progress['bill_id']}")["bill"]
            progress["arrived"] = str(bill_now.get("status") or "")
            save("arrived")
        if "attached" not in progress:
            progress["attached"] = _attach(zoho, bill, progress["bill_id"])
            save("attached")
        if "noted" not in progress:
            zoho.post(
                f"bills/{progress['bill_id']}/comments", {"description": _note(bill, progress)}
            )
            progress["noted"] = True
            save("noted")
        total = zoho.get(f"bills/{progress['bill_id']}")["bill"].get("total")
    except ZohoApiError as exc:
        if exc.access:
            raise PostingAccessDenied(str(exc), reconnect=exc.access == 403) from exc
        if exc.temporary:
            raise PostingUnavailable(str(exc), exc.retry_after) from exc
        raise PostingRefused(str(exc)) from exc
    return Posted(
        external_id=progress["bill_id"],
        total=Decimal(str(total)) if total is not None else None,
        contact_external_id=progress["contact_id"],
        contact_created=bool(progress["contact_created"]),
        due_date_from="document" if bill.due_date else FROM_TERMS,
        attached=bool(progress["attached"]),
        arrived_as=arrival(progress["arrived"]),
    )


def arrival(status: str) -> Arrival:
    """What a bill's status in Zoho means for the accountant; anything unknown counts as final,
    so it is never shown as waiting when it may not be."""
    return ARRIVALS.get(status, Arrival.FINAL)


def _ours(zoho: ZohoClient, key: str) -> str | None:
    """The bill this outbox row already created, found by its reference number."""
    found = zoho.get("bills", reference_number=key).get("bills", [])
    return str(found[0]["bill_id"]) if found else None


def _refuse_if_already_in_zoho(zoho: ZohoClient, bill: PostingBill, vendor_id: str) -> None:
    found = zoho.get("bills", bill_number=bill.invoice_number, vendor_id=vendor_id).get("bills", [])
    live = [b for b in found if b.get("status") != "void"]
    if live:
        raise PostingRefused(
            f"bill {bill.invoice_number} from this supplier is already in Zoho Books "
            f"({live[0].get('status', 'unknown status').replace('_', ' ')}): reject this one as "
            "a duplicate, or correct the invoice number"
        )


def account_ids(zoho: ZohoClient) -> dict[str, str]:
    """Account code or ID -> Zoho account ID: a line holds the code, or the ID when Zoho has
    no code for the account (master data, CODE_IS_REFERENCE)."""
    accounts: dict[str, str] = {}
    for account in zoho.pages("chartofaccounts", "chartofaccounts", filter_by="AccountType.All"):
        account_id = str(account["account_id"])
        accounts[account_id] = account_id
        if account.get("account_code"):
            accounts[str(account["account_code"])] = account_id
    return accounts


def _clear_key(zoho: ZohoClient, bill: PostingBill, progress: MutableMapping[str, Any]) -> bool:
    """Send the bill again exactly as created, with no reference number instead of our key: the
    PO number read is for the checks only, never sent. False = Zoho refused: the bill is fine,
    the key stays on it."""
    body = _bill(bill, progress["contact_id"], account_ids(zoho), "")
    try:
        zoho.put(f"bills/{progress['bill_id']}", body)
    except ZohoApiError as exc:
        if exc.temporary or exc.access:
            raise
        return False
    return True


def _bill(
    bill: PostingBill, vendor_id: str, accounts: dict[str, str], reference: str
) -> dict[str, Any]:
    """The bill as sent. `reference`: our key at the create (found again by a retry: Zoho has no
    idempotency key), then "" once the bill's ID is saved."""
    lines = []
    for number, line in enumerate(bill.lines, 1):
        account_id = accounts.get(line.account_code)
        if account_id is None:
            raise PostingRefused(
                f"line {number}: account {line.account_code} is not in Zoho Books: sync the "
                "master data and choose the account again"
            )
        item: dict[str, Any] = {
            "account_id": account_id,
            "rate": line.unit_amount,
            "quantity": line.quantity,
        }
        if line.description:
            item["description"] = line.description
        if line.tax_code != NO_VAT:
            item["tax_id"] = line.tax_code
        lines.append(item)
    body: dict[str, Any] = {
        "vendor_id": vendor_id,
        "bill_number": bill.invoice_number,
        "reference_number": reference,
        "is_inclusive_tax": bill.amount_type is AmountType.INCLUSIVE,
        # On the create and on every edit: without it Zoho makes the bill Open (decision 114).
        "is_draft": True,
        "line_items": lines,
    }
    optional = {
        "date": bill.invoice_date.isoformat() if bill.invoice_date else None,
        "due_date": bill.due_date.isoformat() if bill.due_date else None,  # else Zoho's terms
        "location_id": bill.location,  # decision 108; left out: the organisation's main one
    }
    return body | {name: value for name, value in optional.items() if value}


def _submit(zoho: ZohoClient, bill_id: str) -> bool:
    """Submit for approval; False = not submitted (Zoho refused: the organisation has no bill
    approvals, and the bill stays a draft)."""
    if zoho.get(f"bills/{bill_id}")["bill"].get("status") == PENDING_APPROVAL:
        return True  # a retry: already submitted
    try:
        zoho.post(f"bills/{bill_id}/submit")
    except ZohoApiError as exc:
        if exc.temporary:
            raise
        return False
    return True


def _attach(zoho: ZohoClient, bill: PostingBill, bill_id: str) -> bool:
    """Attach the original once (a retry finds it there). False = not attached."""
    file = bill.attachment
    if file is None or file.mime_type not in ATTACHABLE:
        return False
    if len(file.content) > MAX_ATTACHMENT_BYTES:
        return False  # the original stays in Missan's folders
    there = zoho.get(f"bills/{bill_id}")["bill"].get("documents") or []
    if any(d.get("file_name") == file.file_name for d in there):
        return True
    try:
        zoho.post_file(f"bills/{bill_id}/attachment", file.file_name, file.content, file.mime_type)
    except ZohoApiError as exc:
        if exc.temporary:
            raise
        return False  # refused (type or size): the bill itself is fine
    return True


def _note(bill: PostingBill, progress: MutableMapping[str, Any]) -> str:
    note = bill.note
    if not bill.due_date:
        note += f" No due date was printed: it was set from the {FROM_TERMS}."
    arrived = arrival(progress["arrived"])
    if arrived is Arrival.DRAFT:
        note += " Sent as a draft: check it, then Mark as Open."
    elif arrived is Arrival.FINAL:
        note += " Zoho Books made it Open at once, not a draft: check it now."
    if bill.attachment and not progress["attached"]:
        note += " The original file could not be attached: it is in Missan's folders."
    if not progress.get("cleared", True):
        note += " Its order number is our sending key: Zoho Books would not take it cleared."
    return note


NOT_FOUND = 1002  # Zoho: "Bill does not exist." (deleted)


def is_deleted(zoho: ZohoClient, bill_id: str) -> bool:
    """Zoho removes a deleted bill (404, code 1002) and keeps a voided one as "void"."""
    try:
        bill = zoho.get(f"bills/{bill_id}").get("bill") or {}
    except ZohoApiError as exc:
        if exc.status == 404 or exc.code == NOT_FOUND:
            return True
        if exc.access:
            raise PostingAccessDenied(str(exc), reconnect=exc.access == 403) from exc
        raise PostingUnavailable(str(exc), exc.retry_after) from exc
    return bill.get("status") == "void"
