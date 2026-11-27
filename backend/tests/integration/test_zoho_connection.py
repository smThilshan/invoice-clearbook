"""Connecting a client to Zoho Books (decision 74) through the API, against a fake Zoho: the data
centre the sign-in names is kept with the connection and used for every later call."""

from collections.abc import Iterator
from dataclasses import replace
from datetime import UTC, datetime, timedelta
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

import httpx
import pytest
from fastapi.testclient import TestClient
from sqlalchemy import func, select
from sqlalchemy.orm import Session

from app.adapters.accounting.registry import PROVIDERS, Registry
from app.adapters.accounting.zoho.auth import ZohoAuth
from app.adapters.accounting.zoho.books import ZohoBooks
from app.core.config import Settings
from app.domain.enums import AccountingProvider, Role
from app.models import AccountingConnection, Outlet, PendingSignIn
from app.services import accounting_connections as connections
from tests.integration.factories import CLIENT, make_client
from tests.integration.test_xero_connection import SETTINGS as XERO_SETTINGS
from tests.login import log_in

pytestmark = pytest.mark.integration

SETTINGS = Settings(
    _env_file=None,
    zoho_client_id="app-id",
    zoho_client_secret="app-secret",
    token_key=XERO_SETTINGS.token_key,
)


class FakeZoho:
    """Zoho's accounts and organisations services, as plain HTTP."""

    def __init__(self) -> None:
        self.hosts: list[str] = []
        self.requests: list[httpx.Request] = []
        self.revoked: list[str] = []
        self.organisations = [{"organization_id": "905001", "name": "Missan Test"}]
        self.locations: list[dict[str, object]] | None = None  # None: Zoho refuses the list

    def __call__(self, request: httpx.Request) -> httpx.Response:
        self.hosts.append(request.url.host)
        self.requests.append(request)
        if request.url.path == "/oauth/v2/token/revoke":
            self.revoked.append(request.url.params["token"])
            return httpx.Response(200, json={"status": "success"})
        if request.url.path == "/oauth/v2/token":
            form = request.content.decode()
            refreshing = "grant_type=refresh_token" in form
            return httpx.Response(200, json={
                "access_token": "access-2" if refreshing else "access-1", "expires_in": 3600,
                **({} if refreshing else {"refresh_token": "refresh-1"}),
            })  # fmt: skip
        if request.url.path == "/books/v3/organizations":
            return httpx.Response(200, json={"code": 0, "organizations": self.organisations})
        if request.url.path == "/books/v3/chartofaccounts":
            return httpx.Response(200, json={"code": 0, "chartofaccounts": [
                {"account_id": "4600400", "account_name": "Office Supplies",
                 "account_type": "expense", "account_code": "", "is_active": True},
                {"account_id": "4600401", "account_name": "Cost of Goods Sold",
                 "account_type": "cost_of_goods_sold", "account_code": "5000", "is_active": True},
                {"account_id": "4600402", "account_name": "Advertising",
                 "account_type": "expense", "account_code": "", "is_active": True},
                {"account_id": "4600361", "account_name": "Petty Cash",
                 "account_type": "cash", "account_code": "", "is_active": True},
            ]})  # fmt: skip
        if request.url.path == "/books/v3/settings/taxes":
            return httpx.Response(200, json={"code": 0, "taxes": [
                {"tax_id": "46001", "tax_name": "Standard Rate", "tax_percentage": 5},
            ]})  # fmt: skip
        if request.url.path == "/books/v3/contacts":
            return httpx.Response(200, json={"code": 0, "contacts": [
                {"contact_id": "46100", "contact_name": "Al Shahama Supermarket"},
            ]})  # fmt: skip
        if request.url.path == "/books/v3/locations" and self.locations is not None:
            return httpx.Response(200, json={"code": 0, "locations": self.locations})
        return httpx.Response(404)


def zoho_registry(zoho: FakeZoho) -> Registry:
    http = httpx.Client(transport=httpx.MockTransport(zoho))
    entry = replace(
        PROVIDERS[AccountingProvider.ZOHO],
        connector=lambda s: ZohoAuth(s, http),
        system=lambda token, organisation, region: ZohoBooks(token, organisation, region, http),
    )
    return {AccountingProvider.ZOHO: entry}


@pytest.fixture
def zoho() -> FakeZoho:
    return FakeZoho()


@pytest.fixture
def api(session: Session, tmp_path: Path, zoho: FakeZoho) -> Iterator[TestClient]:
    from app.api.accounting import get_enqueue_sweep, get_registry
    from app.core.config import get_settings
    from app.core.db import get_session
    from app.main import create_app

    make_client(session, tmp_path / "Cafe Al Noor")
    app = create_app(SETTINGS)
    log_in(app)
    app.dependency_overrides[get_session] = lambda: session
    app.dependency_overrides[get_settings] = lambda: SETTINGS
    app.dependency_overrides[get_registry] = lambda: zoho_registry(zoho)
    app.dependency_overrides[get_enqueue_sweep] = lambda: lambda client_id: None
    with TestClient(app, follow_redirects=False) as client:
        yield client


def sign_in(api: TestClient, server: str = "https://accounts.zoho.ae") -> httpx.Response:
    start = api.get("/zoho/connect", params={"client_id": CLIENT})
    state = start.headers["location"].split("state=")[1]
    return api.get(
        "/zoho/callback",
        params={"code": "code-1", "state": state, "location": "ae", "accounts-server": server},
    )


def test_a_client_connects_in_its_data_centre(
    api: TestClient, session: Session, zoho: FakeZoho
) -> None:
    back = sign_in(api)
    status = api.get(f"/clients/{CLIENT}/accounting").json()
    connection = connections.connection_of(session, CLIENT)

    assert "connected=Missan+Test" in back.headers["location"]
    assert "system=Zoho+Books" in back.headers["location"]
    assert zoho.hosts == ["accounts.zoho.ae", "www.zohoapis.ae"]
    assert connection is not None
    assert (connection.tenant_id, connection.region) == ("905001", "ae")
    assert "refresh-1" not in connection.refresh_token  # stored encrypted
    assert (status["provider_name"], status["organisation"]) == ("Zoho Books", "Missan Test")


def test_renewing_and_disconnecting_use_the_connections_data_centre(
    api: TestClient, session: Session, zoho: FakeZoho
) -> None:
    sign_in(api)
    connection = connections.connection_of(session, CLIENT)
    assert connection is not None
    connection.expires_at = datetime.now(UTC) + timedelta(seconds=30)
    zoho.hosts.clear()

    token = connections.access_token(session, SETTINGS, zoho_registry(zoho), CLIENT)
    connections.disconnect(session, SETTINGS, zoho_registry(zoho), CLIENT)

    assert token == "access-2"
    assert zoho.hosts == ["accounts.zoho.ae", "accounts.zoho.ae"]
    assert zoho.revoked == ["refresh-1"]  # renewing kept the one refresh token
    assert connections.connection_of(session, CLIENT) is None


# --- a login that opens several organisations (decision 110) ---------------------------------


def held_reference(api: TestClient, zoho: FakeZoho) -> str:
    """Sign in with a login that opens two organisations; the reference the Workbench gets."""
    zoho.organisations.append({"organization_id": "905002", "name": "Another Client LLC"})
    back = sign_in(api)
    query = parse_qs(urlsplit(back.headers["location"]).query)
    assert query["client"] == [CLIENT]
    return query["choose"][0]


def test_a_login_that_opens_several_organisations_is_held_for_a_choice_never_guessed(
    api: TestClient, session: Session, zoho: FakeZoho
) -> None:
    reference = held_reference(api, zoho)

    held = api.get(f"/accounting/sign-ins/{reference}").json()

    assert connections.connection_of(session, CLIENT) is None  # nothing connected yet
    assert (held["client_id"], held["provider_name"]) == (CLIENT, "Zoho Books")
    assert [o["name"] for o in held["organisations"]] == ["Missan Test", "Another Client LLC"]
    pending = session.scalars(select(PendingSignIn)).one()
    assert "refresh-1" not in pending.refresh_token  # stored encrypted
    assert "access-1" not in pending.access_token
    assert pending.reference == reference and len(reference) >= 40  # random, unguessable


def test_choosing_connects_that_organisation_once(
    api: TestClient, session: Session, zoho: FakeZoho
) -> None:
    reference = held_reference(api, zoho)

    chosen = api.post(f"/accounting/sign-ins/{reference}/choose",
                      json={"organisation_id": "905002"})  # fmt: skip
    again = api.post(f"/accounting/sign-ins/{reference}/choose",
                     json={"organisation_id": "905001"})  # fmt: skip

    assert chosen.status_code == 200, chosen.text
    assert chosen.json()["organisation"] == "Another Client LLC"
    connection = connections.connection_of(session, CLIENT)
    assert connection is not None
    assert (connection.tenant_id, connection.region) == ("905002", "ae")
    assert "refresh-1" not in connection.refresh_token
    assert again.status_code == 409  # used up: never a second connection from one sign-in
    assert session.scalars(select(PendingSignIn)).all() == []
    assert connections.access_token(session, SETTINGS, zoho_registry(zoho), CLIENT) == "access-1"


def test_only_an_organisation_the_login_opens_can_be_chosen(
    api: TestClient, session: Session, zoho: FakeZoho
) -> None:
    reference = held_reference(api, zoho)

    forged = api.post(f"/accounting/sign-ins/{reference}/choose",
                      json={"organisation_id": "999999"})  # fmt: skip

    assert forged.status_code == 409
    assert connections.connection_of(session, CLIENT) is None
    assert api.get(f"/accounting/sign-ins/{reference}").status_code == 200  # still to choose


def test_cancelling_forgets_the_sign_in_and_revokes_its_access_at_zoho(
    api: TestClient, session: Session, zoho: FakeZoho
) -> None:
    reference = held_reference(api, zoho)

    cancelled = api.delete(f"/accounting/sign-ins/{reference}")

    assert cancelled.status_code == 204
    assert zoho.revoked == ["refresh-1"]
    assert session.scalars(select(PendingSignIn)).all() == []
    assert api.get(f"/accounting/sign-ins/{reference}").status_code == 410
    assert connections.connection_of(session, CLIENT) is None


def test_a_choice_not_made_in_time_is_refused_and_its_access_revoked(
    api: TestClient, session: Session, zoho: FakeZoho
) -> None:
    reference = held_reference(api, zoho)
    pending = session.scalars(select(PendingSignIn)).one()
    pending.expires_at = datetime.now(UTC) - timedelta(seconds=1)
    session.flush()

    late = api.post(f"/accounting/sign-ins/{reference}/choose",
                    json={"organisation_id": "905001"})  # fmt: skip

    assert late.status_code == 409
    assert "no longer waiting" in late.json()["detail"]
    assert zoho.revoked == ["refresh-1"]
    assert connections.connection_of(session, CLIENT) is None


def test_an_unknown_reference_is_refused(api: TestClient) -> None:
    assert api.get("/accounting/sign-ins/made-up").status_code == 410
    choose = api.post("/accounting/sign-ins/made-up/choose", json={"organisation_id": "905001"})
    assert choose.status_code == 409


def test_the_choice_says_which_organisation_another_company_already_uses(
    api: TestClient, session: Session, zoho: FakeZoho, tmp_path: Path
) -> None:
    other = make_client(session, tmp_path / "Other", client_id="other-company")
    other.name = "Cha Cha Chai"
    session.add(AccountingConnection(
        client_id="other-company", provider=AccountingProvider.ZOHO, tenant_id="905002",
        tenant_name="Another Client LLC", access_token="x", refresh_token="x",
        expires_at=datetime.now(UTC),
    ))  # fmt: skip
    session.flush()
    reference = held_reference(api, zoho)

    held = api.get(f"/accounting/sign-ins/{reference}").json()

    assert {o["name"]: o["connected_to"] for o in held["organisations"]} == {
        "Missan Test": [], "Another Client LLC": ["Cha Cha Chai"],
    }  # fmt: skip


def test_only_an_admin_sees_chooses_or_cancels_a_held_sign_in(
    api: TestClient, session: Session, zoho: FakeZoho
) -> None:
    reference = held_reference(api, zoho)
    log_in(api.app, Role.ACCOUNTANT)  # type: ignore[arg-type]

    seen = api.get(f"/accounting/sign-ins/{reference}")
    chosen = api.post(f"/accounting/sign-ins/{reference}/choose",
                      json={"organisation_id": "905001"})  # fmt: skip
    cancelled = api.delete(f"/accounting/sign-ins/{reference}")

    assert (seen.status_code, chosen.status_code, cancelled.status_code) == (403, 403, 403)
    assert connections.connection_of(session, CLIENT) is None
    assert session.scalars(select(PendingSignIn)).one().reference == reference


def test_a_forged_data_centre_is_refused_before_any_call(api: TestClient, zoho: FakeZoho) -> None:
    back = sign_in(api, server="https://accounts.zoho.evil.com")

    assert "data+centre+we+do+not+know" in back.headers["location"]
    assert zoho.hosts == []


def test_sync_brings_in_accounts_without_numbers_by_name(api: TestClient, zoho: FakeZoho) -> None:
    sign_in(api)

    synced = api.post(f"/clients/{CLIENT}/accounting/sync")
    options = api.get(f"/clients/{CLIENT}/coding-options").json()

    assert synced.status_code == 200, synced.text
    assert {r.url.host for r in zoho.requests if "/books/" in r.url.path} == {"www.zohoapis.ae"}
    assert [(a["code"], a["label"], a["group"]) for a in options["accounts"]] == [
        ("4600402", "Advertising", "Expense"),  # in Zoho's groups and order (decision 112)
        ("4600400", "Office Supplies", "Expense"),
        ("5000", "5000 Cost of Goods Sold", "Cost Of Goods Sold"),
    ]
    assert {t["tax_type"]: t["code"] for t in options["tax_types"]} == {
        "STANDARD_5": "46001",
        "NONE": "NO_VAT",
    }


def location(
    id_: str, name: str, *, primary: bool = False, active: bool = True
) -> dict[str, object]:
    return {"location_id": id_, "location_name": name, "type": "general",
            "is_primary_location": primary, "is_location_active": active}  # fmt: skip


def test_sync_brings_in_the_outlets_and_the_company_lists_its_active_ones(
    api: TestClient, zoho: FakeZoho
) -> None:
    zoho.locations = [
        location("700", "Marina"), location("701", "Head Office", primary=True),
        location("702", "Al Catraz"), location("703", "Closed Kiosk", active=False),
    ]  # fmt: skip
    sign_in(api)

    synced = api.post(f"/clients/{CLIENT}/accounting/sync").json()
    status = api.get(f"/clients/{CLIENT}/accounting").json()

    assert synced["outlets"] == {"created": 4, "updated": 0, "unchanged": 0}
    assert [(o["name"], o["is_primary"]) for o in status["outlets"]] == [
        ("Head Office", True),  # primary first, then by name
        ("Al Catraz", False),
        ("Marina", False),
    ]
    options = api.get(f"/clients/{CLIENT}/coding-options").json()
    assert [o["label"] for o in options["outlets"]] == ["Head Office", "Al Catraz", "Marina"]


def test_an_outlet_gone_from_zoho_is_made_inactive_never_deleted(
    api: TestClient, session: Session, zoho: FakeZoho
) -> None:
    zoho.locations = [location("701", "Head Office", primary=True), location("700", "Marina")]
    sign_in(api)
    api.post(f"/clients/{CLIENT}/accounting/sync")
    zoho.locations = [location("701", "Head Office", primary=True)]

    synced = api.post(f"/clients/{CLIENT}/accounting/sync").json()
    status = api.get(f"/clients/{CLIENT}/accounting").json()

    assert synced["deactivated"] == 1
    assert [o["name"] for o in status["outlets"]] == ["Head Office"]
    options = api.get(f"/clients/{CLIENT}/coding-options").json()
    assert options["outlets"] == []  # one outlet: none is chosen, the box stays hidden
    assert session.scalar(select(func.count()).select_from(Outlet)) == 2  # kept, inactive


def test_a_refused_outlet_list_leaves_the_synced_outlets_as_they_are(
    api: TestClient, zoho: FakeZoho
) -> None:
    zoho.locations = [location("701", "Head Office", primary=True), location("700", "Marina")]
    sign_in(api)
    api.post(f"/clients/{CLIENT}/accounting/sync")
    zoho.locations = None  # Zoho answers 404 for the list

    synced = api.post(f"/clients/{CLIENT}/accounting/sync")
    status = api.get(f"/clients/{CLIENT}/accounting").json()

    assert synced.status_code == 200, synced.text  # accounts, VAT and suppliers still synced
    assert (synced.json()["deactivated"], len(status["outlets"])) == (0, 2)


def test_expenses_are_sent_as_expenses_paid_through_a_synced_account(
    api: TestClient, session: Session
) -> None:
    """Decision 101: always as expenses, not a setting; the usual account is one Zoho pays
    through (decision 89)."""
    before = api.get(f"/clients/{CLIENT}/accounting").json()
    sign_in(api)
    api.post(f"/clients/{CLIENT}/accounting/sync")

    options = api.get(f"/clients/{CLIENT}/coding-options").json()
    status = api.get(f"/clients/{CLIENT}/accounting").json()
    as_bills = api.patch(f"/clients/{CLIENT}", json={"expenses_sent_as": "BILL"})
    usual = api.patch(f"/clients/{CLIENT}", json={"paid_through": "4600361"})
    not_a_payment_account = api.patch(f"/clients/{CLIENT}", json={"paid_through": "4600400"})
    each_time = api.patch(f"/clients/{CLIENT}", json={"paid_through": None})

    assert before["expenses_blocked"] == "connect an accounting system first"
    assert options["paid_through"] == [{"code": "4600361", "label": "Petty Cash", "group": "Cash"}]
    assert (status["expenses_blocked"], status["expenses_where"]) == (None, "Purchases, Expenses")
    assert as_bills.status_code == 422  # no longer a setting
    assert usual.status_code == 200, usual.text
    assert (usual.json()["expenses_sent_as"], usual.json()["paid_through"]) == (
        "EXPENSE", "4600361",
    )  # fmt: skip
    assert not_a_payment_account.status_code == 422
    assert "cannot be paid through that account" in not_a_payment_account.text
    assert (each_time.json()["expenses_sent_as"], each_time.json()["paid_through"]) == (
        "EXPENSE", None,
    )  # fmt: skip
    assert each_time.json()["line_grouping"] == "BY_ITEM"  # settings not sent stay as they are


def test_a_connection_made_before_expenses_sends_them_as_bills_until_connected_again(
    api: TestClient, session: Session
) -> None:
    sign_in(api)
    connection = connections.connection_of(session, CLIENT)
    assert connection is not None
    connection.scopes = "ZohoBooks.bills.ALL ZohoBooks.contacts.ALL ZohoBooks.settings.READ"
    session.flush()

    status = api.get(f"/clients/{CLIENT}/accounting").json()

    assert status["expenses_blocked"] == "connect Zoho Books again to allow sending expenses"
    assert status["expenses_reconnect"] is True  # signing in again asks for the permission
    assert status["expenses_where"] is None  # as bills meanwhile


def test_zoho_without_its_app_keys_says_where_they_go(session: Session, tmp_path: Path) -> None:
    client = make_client(session, tmp_path / "Cafe Al Noor")
    no_keys = Settings(_env_file=None, token_key=SETTINGS.token_key)

    with pytest.raises(connections.AccountingConnectionError, match=r"app keys go in \.env"):
        connections.start(no_keys, PROVIDERS[AccountingProvider.ZOHO], client)
