"""Posting a bill to Zoho Books (decision 74): the sub-steps, what is sent, resuming, refusals.
The fake answers as the Zoho trial did (2026-11-04), and with bill approvals on or off as Missan
Test did (2026-11-28, decision 114). All values are made up."""

import json
from collections.abc import Callable
from dataclasses import replace
from datetime import date
from decimal import Decimal
from typing import Any

import httpx
import pytest

from app.adapters.accounting.base import (
    CREATE_SENT,
    Arrival,
    Attachment,
    PostingAccessDenied,
    PostingBill,
    PostingLine,
    PostingRefused,
    PostingUnavailable,
)
from app.adapters.accounting.zoho.bills import arrival
from app.adapters.accounting.zoho.books import ZohoBooks
from app.adapters.accounting.zoho.links import bill_url
from app.adapters.accounting.zoho.master_data import NO_VAT
from app.domain.enums import AmountType

TRN = "100000000000003"
KEY = "3f6fcc9c-0000-4000-8000-000000000001"
BILL = PostingBill(
    supplier_name="Made-up Trading LLC",
    supplier_tax_number=TRN,
    supplier_external_id=None,
    invoice_number="INV-1",
    invoice_date=date(2026, 5, 4),
    due_date=None,
    currency="AED",
    amount_type=AmountType.EXCLUSIVE,
    lines=[
        PostingLine("Coffee beans", Decimal("3"), Decimal("12.345"), "4600400", "46001"),
        PostingLine("Delivery", Decimal("1"), Decimal("5.00"), "5000", NO_VAT),
    ],
    note="Created by test",
)
PDF = Attachment("bill.pdf", "application/pdf", b"%PDF-1.4 made up")
Handler = Callable[[httpx.Request], httpx.Response | None]


def ok(**body: Any) -> httpx.Response:
    return httpx.Response(200, json={"code": 0, "message": "success", **body})


class FakeZoho:
    """Answers like Zoho Books; `override` can answer a request differently.

    `approvals`: the organisation has bill approvals (Missan Test) or not (ROAST, Cha Cha Chai).
    Without them, Zoho makes a bill Open at once unless the create says `is_draft`, and an edit
    without it opens a draft; submitting is refused. `honours_draft=False`: Zoho one day ignores
    `is_draft` (it is not in its API reference)."""

    def __init__(
        self,
        vendors: list[dict[str, Any]] | None = None,
        *,
        approvals: bool = True,
        honours_draft: bool = True,
    ) -> None:
        self.vendors = vendors or []  # each with contact_id, contact_name, tax_reg_no
        self.approvals = approvals
        self.honours_draft = honours_draft
        self.bills: list[dict[str, Any]] = []
        self.comments: list[str] = []
        self.requests: list[httpx.Request] = []
        self.override: Handler = lambda _: None

    def books(self) -> ZohoBooks:
        http = httpx.Client(transport=httpx.MockTransport(self._answer))
        return ZohoBooks("access-1", "905001", "ae", http)

    def posted(self, path: str) -> list[dict[str, Any]]:
        return [json.loads(r.content) for r in self.requests
                if r.method == "POST" and r.url.path == f"/books/v3/{path}"]  # fmt: skip

    def put(self, path: str) -> list[dict[str, Any]]:
        return [json.loads(r.content) for r in self.requests
                if r.method == "PUT" and r.url.path == f"/books/v3/{path}"]  # fmt: skip

    def _answer(self, request: httpx.Request) -> httpx.Response:
        self.requests.append(request)
        if (special := self.override(request)) is not None:
            return special
        path = request.url.path.removeprefix("/books/v3/")
        params = request.url.params
        if path == "contacts" and request.method == "GET":
            if "search_text" in params:
                return ok(
                    contacts=[
                        v for v in self.vendors if v.get("tax_reg_no") == params["search_text"]
                    ]
                )
            name = params.get("contact_name", "").casefold()
            return ok(contacts=[v for v in self.vendors if v["contact_name"].casefold() == name])
        if path.startswith("contacts/"):
            return ok(contact=next(v for v in self.vendors if v["contact_id"] == path[9:]))
        if path == "contacts":
            vendor = {"contact_id": f"461{len(self.vendors)}", **json.loads(request.content)}
            self.vendors.append(vendor)
            return httpx.Response(201, json={"code": 0, "contact": vendor})
        if path == "chartofaccounts":
            return ok(chartofaccounts=[
                {"account_id": "4600400", "account_code": ""},
                {"account_id": "4600401", "account_code": "5000"},
            ], page_context={"has_more_page": False})  # fmt: skip
        if path == "bills" and request.method == "GET":
            asked = [k for k in ("reference_number", "bill_number", "vendor_id") if k in params]
            found = [b for b in self.bills if all(b.get(k) == params[k] for k in asked)]
            return ok(bills=found)
        if path == "bills":
            body = json.loads(request.content)
            status = "draft" if self.approvals or self._draft(body) else "open"
            bill = {"bill_id": f"470{len(self.bills)}", "status": status, "total": "47.04",
                    "documents": [], **body}  # fmt: skip
            self.bills.append(bill)
            return httpx.Response(201, json={"code": 0, "bill": bill})
        bill = next(b for b in self.bills if path.split("/")[1] == b["bill_id"])
        if request.method == "PUT":
            body = json.loads(request.content)
            if not self.approvals and bill["status"] == "draft" and not self._draft(body):
                bill["status"] = "open"  # as Zoho did: the edit opened the draft
            bill.update({k: v for k, v in body.items() if k != "status"})  # replaces what is sent
            return ok(bill=bill)
        if path.endswith("/submit"):
            if not self.approvals:
                return httpx.Response(400, json={"code": 1001, "message": (
                    "You don't need to submit this bill for approval as Approvals isn't "
                    "configured for the Bill module.")})  # fmt: skip
            if bill["status"] != "draft":
                return httpx.Response(
                    400, json={"code": 1001, "message": "You cannot submit Open Bill."}
                )
            bill["status"] = "pending_approval"
            return ok()
        if path.endswith("/attachment"):
            bill["documents"].append({"file_name": "bill.pdf"})
            return ok()
        if path.endswith("/comments"):
            self.comments.append(json.loads(request.content)["description"])
            return ok()
        return ok(bill=bill)

    def _draft(self, body: dict[str, Any]) -> bool:
        return self.honours_draft and body.get("is_draft") is True


def send(zoho: FakeZoho, bill: PostingBill = BILL, progress: dict[str, Any] | None = None) -> Any:
    progress = {} if progress is None else progress
    return zoho.books().post_bill(bill, key=KEY, progress=progress, save=lambda _: None)


def test_a_new_supplier_is_created_and_the_bill_submitted_for_approval() -> None:
    zoho = FakeZoho()

    posted = send(zoho, replace(BILL, attachment=PDF))

    [vendor] = zoho.posted("contacts")
    assert vendor == {"contact_name": "Made-up Trading LLC", "contact_type": "vendor",
                      "tax_treatment": "vat_registered", "tax_reg_no": TRN}  # fmt: skip
    [body] = zoho.posted("bills")
    assert body == {
        "vendor_id": "4610", "bill_number": "INV-1", "reference_number": KEY,
        "is_inclusive_tax": False, "is_draft": True, "date": "2026-05-04",
        "line_items": [
            {"account_id": "4600400", "rate": 12.345, "quantity": 3,
             "description": "Coffee beans", "tax_id": "46001"},
            {"account_id": "4600401", "rate": 5.00, "quantity": 1, "description": "Delivery"},
        ],
    }  # fmt: skip
    assert zoho.bills[0]["status"] == "pending_approval"
    assert posted.arrived_as is Arrival.AWAITING_APPROVAL
    assert (posted.external_id, posted.total, posted.contact_created) == (
        "4700", Decimal("47.04"), True)  # fmt: skip
    assert (posted.attached, posted.due_date_from) == (True, "payment terms in Zoho Books")
    assert zoho.comments == ["Created by test No due date was printed: it was set from the "
                             "payment terms in Zoho Books."]  # fmt: skip


def test_money_goes_as_exact_numbers() -> None:
    zoho = FakeZoho()

    send(zoho)

    raw = next(r.content for r in zoho.requests
               if r.method == "POST" and r.url.path.endswith("/bills"))  # fmt: skip
    assert b'"rate": 12.345' in raw and b'"rate": 5.00' in raw


def test_a_supplier_is_found_by_its_trn_on_its_own_record() -> None:
    zoho = FakeZoho([{"contact_id": "46199", "contact_name": "Other Name LLC", "tax_reg_no": TRN}])

    posted = send(zoho)

    assert (posted.contact_external_id, posted.contact_created) == ("46199", False)
    assert zoho.posted("contacts") == []


def test_a_supplier_whose_name_zoho_says_is_taken_is_used() -> None:
    zoho = FakeZoho()
    taken = {"contact_id": "46150", "contact_name": "Made-up Trading LLC"}

    def name_taken(request: httpx.Request) -> httpx.Response | None:
        if request.method == "POST" and request.url.path.endswith("/contacts"):
            zoho.vendors.append(taken)
            return httpx.Response(400, json={"code": 3062, "message": "already exists"})
        return None

    zoho.override = name_taken
    posted = send(zoho, replace(BILL, supplier_tax_number=None))

    assert posted.contact_external_id == "46150"


def test_a_printed_due_date_and_vat_included_go_as_they_are() -> None:
    zoho = FakeZoho()

    posted = send(zoho, replace(BILL, due_date=date(2026, 6, 3), amount_type=AmountType.INCLUSIVE))

    [body] = zoho.posted("bills")
    assert (body["due_date"], body["is_inclusive_tax"]) == ("2026-06-03", True)
    assert posted.due_date_from == "document"


def test_the_same_bill_already_in_zoho_is_refused_before_anything_is_created() -> None:
    zoho = FakeZoho([{"contact_id": "46199", "contact_name": "Made-up Trading LLC"}])
    zoho.bills.append({"bill_id": "4699", "bill_number": "INV-1", "vendor_id": "46199",
                       "reference_number": "another-row", "status": "open"})  # fmt: skip

    with pytest.raises(PostingRefused, match="INV-1 from this supplier is already in Zoho"):
        send(zoho, replace(BILL, supplier_tax_number=None))

    assert zoho.posted("bills") == []


def test_after_a_crash_during_the_create_the_bill_is_found_not_made_twice() -> None:
    zoho = FakeZoho()
    zoho.bills.append({"bill_id": "4690", "reference_number": KEY, "status": "draft",
                       "total": "47.04", "documents": []})  # fmt: skip
    progress = {"contact_id": "46199", "contact_created": True, "checked": True, CREATE_SENT: True}

    posted = send(zoho, progress=progress)

    assert posted.external_id == "4690"
    assert zoho.posted("bills") == []


def test_finished_sub_steps_are_not_done_again() -> None:
    zoho = FakeZoho()
    progress: dict[str, Any] = {}
    send(zoho, progress=progress)
    requests = len(zoho.requests)

    send(zoho, progress=progress)

    assert [r.url.path for r in zoho.requests[requests:]] == ["/books/v3/bills/4700"]  # the total
    assert len(zoho.bills) == 1


def test_without_bill_approvals_the_bill_arrives_as_a_draft_and_says_so() -> None:
    zoho = FakeZoho(approvals=False)  # as ROAST and Cha Cha Chai (decision 114)

    posted = send(zoho, replace(BILL, attachment=PDF))

    assert zoho.bills[0]["status"] == "draft"  # through the edit, the attachment and the note
    assert posted.arrived_as is Arrival.DRAFT
    assert zoho.comments[0].endswith(" Sent as a draft: check it, then Mark as Open.")


def test_every_create_and_edit_says_draft_or_zoho_opens_the_bill() -> None:
    zoho = FakeZoho(approvals=False)

    send(zoho)

    [created] = zoho.posted("bills")
    [edited] = zoho.put("bills/4700")
    assert created["is_draft"] is True and edited["is_draft"] is True


def test_a_bill_zoho_makes_open_anyway_is_reported_final_never_hidden() -> None:
    zoho = FakeZoho(approvals=False, honours_draft=False)

    posted = send(zoho)

    assert zoho.bills[0]["status"] == "open"
    assert posted.arrived_as is Arrival.FINAL  # the accountant sees "Open in Zoho" at once
    assert zoho.comments[0].endswith(" Zoho Books made it Open at once, not a draft: check it now.")


def test_how_the_bill_arrived_is_read_once_never_from_what_the_accountant_did_later() -> None:
    zoho = FakeZoho(approvals=False)
    progress: dict[str, Any] = {}
    send(zoho, progress=progress)
    zoho.bills[0]["status"] = "open"  # the accountant checked it and pressed Mark as Open
    del progress["noted"]  # a crash before the note was saved: the posting resumes

    posted = send(zoho, progress=progress)

    assert posted.arrived_as is Arrival.DRAFT
    submits = [r for r in zoho.requests if r.url.path.endswith("/submit")]
    assert len(submits) == 1  # tried once, on the first attempt: never again


def test_a_crash_before_the_arrival_was_saved_reads_it_on_the_resume() -> None:
    zoho = FakeZoho()
    progress: dict[str, Any] = {}
    send(zoho, progress=progress)
    for step in ("arrived", "attached", "noted"):
        del progress[step]

    posted = send(zoho, progress=progress)

    assert posted.arrived_as is Arrival.AWAITING_APPROVAL


@pytest.mark.parametrize(
    ("status", "arrived"),
    [("draft", Arrival.DRAFT), ("pending_approval", Arrival.AWAITING_APPROVAL),
     ("open", Arrival.FINAL), ("overdue", Arrival.FINAL), ("paid", Arrival.FINAL),
     ("", Arrival.FINAL), ("something_new", Arrival.FINAL)],
)  # fmt: skip
def test_any_status_but_draft_or_pending_approval_counts_as_final(
    status: str, arrived: Arrival
) -> None:
    assert arrival(status) is arrived


def test_a_file_zoho_cannot_take_leaves_the_bill_and_says_so() -> None:
    zoho = FakeZoho()

    posted = send(zoho, replace(BILL, attachment=Attachment("a.heic", "image/heic", b"x")))

    assert posted.attached is False
    assert "could not be attached" in zoho.comments[0]


def test_a_receipt_without_a_number_is_sent_back_before_anything_is_sent() -> None:
    zoho = FakeZoho()

    with pytest.raises(PostingRefused, match="needs a bill number"):
        send(zoho, replace(BILL, invoice_number=None))

    assert zoho.requests == []


def test_an_account_no_longer_in_zoho_is_sent_back_with_the_line() -> None:
    zoho = FakeZoho()
    bill = replace(BILL, lines=[PostingLine("x", Decimal(1), Decimal(1), "9999", "46001")])

    with pytest.raises(PostingRefused, match="line 1: account 9999 is not in Zoho Books"):
        send(zoho, bill)


def test_zoho_refusing_the_content_gives_its_message() -> None:
    zoho = FakeZoho()
    zoho.override = lambda r: (
        httpx.Response(400, json={"code": 13011, "message": "A bill with this number exists"})
        if r.method == "POST" and r.url.path.endswith("/bills")
        else None
    )

    with pytest.raises(PostingRefused, match="A bill with this number exists"):
        send(zoho)


@pytest.mark.parametrize("status", [429, 500])
def test_a_busy_or_down_zoho_means_try_again_later(status: int) -> None:
    zoho = FakeZoho()
    zoho.override = lambda r: httpx.Response(status, json={"code": 44, "message": "busy"})

    with pytest.raises(PostingUnavailable):
        send(zoho)


@pytest.mark.parametrize(("status", "reconnect"), [(401, False), (403, True)])
def test_a_refused_access_says_if_a_new_sign_in_is_needed(status: int, reconnect: bool) -> None:
    zoho = FakeZoho()
    zoho.override = lambda r: httpx.Response(status, json={"code": 57, "message": "no"})

    with pytest.raises(PostingAccessDenied) as caught:
        send(zoho)

    assert caught.value.reconnect is reconnect


def test_a_sent_bill_links_to_its_organisation_in_its_data_centre() -> None:
    assert bill_url("ae:905001", "4700") == "https://books.zoho.ae/app/905001#/bills/4700"
    assert bill_url(None, "4700") is None
    assert bill_url("evil.com:905001", "4700") is None


@pytest.mark.parametrize(
    ("answer", "gone"),
    [
        (httpx.Response(404, json={"code": 1002, "message": "Bill does not exist."}), True),
        (ok(bill={"bill_id": "4700", "status": "void"}), True),
        (ok(bill={"bill_id": "4700", "status": "pending_approval"}), False),
    ],
)
def test_a_deleted_or_voided_bill_is_gone(answer: httpx.Response, gone: bool) -> None:
    zoho = FakeZoho()
    zoho.override = lambda _: answer

    assert zoho.books().is_deleted("4700") is gone


def test_asking_a_busy_zoho_if_a_bill_is_gone_means_try_later() -> None:
    zoho = FakeZoho()
    zoho.override = lambda _: httpx.Response(429, json={"code": 44, "message": "busy"})

    with pytest.raises(PostingUnavailable):
        zoho.books().is_deleted("4700")


# --- our sending key is not left on the bill (decision 100) ----------------------------------


def test_the_key_is_used_to_create_then_the_order_number_is_left_empty() -> None:
    zoho = FakeZoho()

    send(zoho)

    [created] = zoho.posted("bills")
    [cleared] = zoho.put("bills/4700")
    assert created["reference_number"] == KEY  # a crash during the create finds it by this
    assert cleared == created | {"reference_number": ""}  # the same bill, sent whole
    assert (zoho.bills[0]["reference_number"], zoho.bills[0]["bill_number"]) == ("", "INV-1")
    order = [(r.method, r.url.path.rsplit("/", 1)[-1]) for r in zoho.requests
             if r.method in ("POST", "PUT") and "/bills" in r.url.path]  # fmt: skip
    assert order[:3] == [("POST", "bills"), ("PUT", "4700"), ("POST", "submit")]  # still a draft


def test_after_a_crash_during_the_create_the_bill_is_found_by_its_key_then_cleared() -> None:
    zoho = FakeZoho()
    zoho.bills.append({"bill_id": "4690", "reference_number": KEY, "status": "draft",
                       "total": "47.04", "documents": []})  # fmt: skip
    progress = {"contact_id": "46199", "contact_created": True, "checked": True, CREATE_SENT: True}

    send(zoho, progress=progress)

    assert zoho.posted("bills") == []  # never made twice
    assert (zoho.bills[0]["reference_number"], progress["cleared"]) == ("", True)


def test_a_crash_after_the_bill_is_saved_clears_it_without_looking_for_it() -> None:
    zoho = FakeZoho()
    zoho.bills.append({"bill_id": "4690", "reference_number": KEY, "status": "draft",
                       "total": "47.04", "documents": []})  # fmt: skip
    progress = {"contact_id": "46199", "contact_created": True, "checked": True,
                CREATE_SENT: True, "bill_id": "4690"}  # fmt: skip

    send(zoho, progress=progress)

    assert zoho.posted("bills") == []
    searched = [r for r in zoho.requests if "reference_number" in r.url.params]
    assert searched == []
    assert zoho.bills[0]["reference_number"] == ""


def test_once_cleared_a_fresh_attempt_is_refused_as_a_duplicate_never_made_twice() -> None:
    """Saved progress is never lost (each step is committed), but if it were, the bill's own
    number from this supplier still stops a second one."""
    zoho = FakeZoho()
    send(zoho)

    with pytest.raises(PostingRefused, match="INV-1 from this supplier is already in Zoho"):
        send(zoho)

    assert len(zoho.bills) == 1


def test_zoho_refusing_the_update_leaves_the_bill_sent_and_says_so() -> None:
    zoho = FakeZoho()
    zoho.override = lambda r: (
        httpx.Response(400, json={"code": 4000, "message": "cannot edit"})
        if r.method == "PUT" else None
    )  # fmt: skip

    posted = send(zoho)

    assert posted.external_id == "4700"
    assert zoho.bills[0]["reference_number"] == KEY
    assert zoho.comments[0].endswith(
        "Its order number is our sending key: Zoho Books would not take it cleared."
    )


def test_a_busy_zoho_during_the_update_means_try_again_and_the_bill_is_not_made_twice() -> None:
    zoho = FakeZoho()
    progress: dict[str, Any] = {}
    zoho.override = lambda r: httpx.Response(503, json={}) if r.method == "PUT" else None

    with pytest.raises(PostingUnavailable):
        send(zoho, progress=progress)
    zoho.override = lambda _: None
    send(zoho, progress=progress)

    assert len(zoho.posted("bills")) == 1
    assert zoho.bills[0]["reference_number"] == ""


def test_a_bill_goes_to_its_outlets_location_and_keeps_it_when_cleared() -> None:
    zoho = FakeZoho()

    send(zoho, replace(BILL, location="1579923000000223034"))

    [created] = zoho.posted("bills")
    [cleared] = zoho.put("bills/4700")
    assert created["location_id"] == "1579923000000223034"  # decision 108
    assert cleared["location_id"] == "1579923000000223034"  # the update never moves it


def test_a_bill_without_an_outlet_names_no_location() -> None:
    zoho = FakeZoho()

    send(zoho)

    [created] = zoho.posted("bills")
    assert "location_id" not in created  # Zoho records it against the main one, as before
