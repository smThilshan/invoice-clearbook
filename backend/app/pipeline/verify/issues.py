"""What a check reports: an issue on a field, with a severity and a reason for the accountant.

Errors block approval; warnings are shown in yellow (architecture §8). A choice still to
make blocks approval too, but says nothing is wrong with the document (decision 111).
Issues flag, they never change the data (rule 8). Messages are for the Workbench and may quote
document values, so issues are stored with the document and never logged.
"""

from dataclasses import asdict, dataclass
from enum import StrEnum
from typing import Any


class Severity(StrEnum):
    ERROR = "ERROR"  # blocks approval: something on the document looks wrong (Exception)
    WARNING = "WARNING"  # shown, does not block
    # Decision 111: something only the accountant can choose (the paid-through account, the
    # outlet) is not chosen yet. Blocks approval like an error, but is not a problem with the
    # document: it never makes it an Exception, and is shown calmly, not in red.
    CHOICE = "CHOICE"


@dataclass(frozen=True, slots=True)
class Issue:
    code: str  # stable identifier, e.g. "totals_mismatch" (for filters, stats, tests)
    severity: Severity
    field: str | None  # e.g. "total", "lines[2].amount"; None = whole document
    message: str
    # The value printed on the document, when a check read it itself (e.g. the supplier TRN):
    # offered to the accountant in review, never applied automatically (rule 8).
    suggestion: str | None = None
    # Charges outside the lines that explain the total (task 4.13), offered as new lines:
    # [{"label": "Delivery fee", "amount": "5.99"}]. Never applied automatically.
    charges: list[dict[str, str]] | None = None

    def to_json(self) -> dict[str, Any]:
        return asdict(self)
