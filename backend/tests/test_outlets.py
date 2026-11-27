"""Choosing a document's outlet (decision 108): by our code or the accountant, never the model."""

from decimal import Decimal

from app.domain.enums import DocumentType
from app.domain.invoice import Invoice
from app.pipeline.outlets import choose_outlet
from app.pipeline.verify.issues import Issue, Severity

MARINA, CATRAZ, HEAD = "o-marina", "o-catraz", "o-head"
THREE = {HEAD: "Head Office", CATRAZ: "Al Catraz", MARINA: "Marina"}
NONE: frozenset[str] = frozenset()
CHOSEN = frozenset({"outlet"})


def receipt(outlet: str | None = None) -> Invoice:
    return Invoice(document_type=DocumentType.RECEIPT, total=Decimal("10.50"), outlet=outlet)


def codes(issues: list[Issue]) -> list[str]:
    return [issue.code for issue in issues]


def test_with_no_outlet_or_only_one_none_is_chosen_and_nothing_is_asked() -> None:
    for outlets in ({}, {HEAD: "Head Office"}):
        invoice, issues = choose_outlet(receipt(MARINA), outlets, run_outlet=MARINA,
                                        verified=CHOSEN)  # fmt: skip
        assert (invoice.outlet, issues) == (None, [])  # the system records it at its main one


def test_the_runs_outlet_is_every_documents_outlet() -> None:
    invoice, issues = choose_outlet(receipt(), THREE, run_outlet=CATRAZ, verified=NONE)

    assert (invoice.outlet, issues) == (CATRAZ, [])


def test_the_accountants_choice_stays_over_the_runs() -> None:
    invoice, issues = choose_outlet(receipt(MARINA), THREE, run_outlet=CATRAZ, verified=CHOSEN)

    assert (invoice.outlet, issues) == (MARINA, [])


def test_an_outlet_not_chosen_by_the_accountant_follows_the_run() -> None:
    invoice, _ = choose_outlet(receipt(MARINA), THREE, run_outlet=CATRAZ, verified=NONE)

    assert invoice.outlet == CATRAZ


def test_no_outlet_for_the_run_blocks_approval_until_one_is_chosen() -> None:
    invoice, issues = choose_outlet(receipt(), THREE, run_outlet=None, verified=NONE)

    assert invoice.outlet is None
    assert codes(issues) == ["outlet_missing"]
    assert (issues[0].severity, issues[0].field) == (Severity.CHOICE, "outlet")  # blocks Approve


def test_a_run_outlet_closed_since_is_not_used() -> None:
    invoice, issues = choose_outlet(receipt(), THREE, run_outlet="o-closed", verified=NONE)

    assert (invoice.outlet, codes(issues)) == (None, ["outlet_missing"])


def test_a_chosen_outlet_closed_since_is_an_error_not_silently_changed() -> None:
    invoice, issues = choose_outlet(receipt("o-closed"), THREE, run_outlet=CATRAZ,
                                    verified=CHOSEN)  # fmt: skip

    assert (invoice.outlet, codes(issues)) == ("o-closed", ["outlet_invalid"])
