"""SQLAlchemy tables. Every table has client_id, except users (decision 71) and Missan's
SharePoint sign-in (decision 83)."""

from app.models.accounting_connection import AccountingConnection
from app.models.audit_log import AuditLog
from app.models.base import Base
from app.models.client import Client
from app.models.deletion import Deletion
from app.models.document import Correction, Document, Extraction
from app.models.master_data import Contact, LedgerAccount, Outlet, TaxRate
from app.models.outbox import Outbox, OutboxStatus
from app.models.pending_sign_in import PendingSignIn
from app.models.run import Run, RunStatus
from app.models.sharepoint_connection import SharePointConnection
from app.models.user import User
from app.models.vendor_mapping import VendorMapping

__all__ = [
    "AccountingConnection",
    "AuditLog",
    "Base",
    "Client",
    "Contact",
    "Correction",
    "Deletion",
    "Document",
    "Extraction",
    "LedgerAccount",
    "Outbox",
    "OutboxStatus",
    "Outlet",
    "PendingSignIn",
    "Run",
    "RunStatus",
    "SharePointConnection",
    "TaxRate",
    "User",
    "VendorMapping",
]
