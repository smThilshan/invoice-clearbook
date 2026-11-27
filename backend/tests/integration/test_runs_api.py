from collections.abc import Iterator
from datetime import UTC, date, datetime, timedelta
from pathlib import Path

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.core.config import Settings
from app.core.db import get_session
from app.domain.enums import AccountingProvider, Direction, DocumentStatus
from app.main import create_app
from app.models import Client, Outlet, Run, RunStatus
from tests.integration.factories import CLIENT, make_client, make_document
from tests.login import log_in

pytestmark = pytest.mark.integration


@pytest.fixture
def enqueued() -> list[str]:
    return []


@pytest.fixture
def client(session: Session, tmp_path: Path, enqueued: list[str]) -> Iterator[TestClient]:
    from app.api.runs import get_enqueue_scan

    root = tmp_path / "Cafe Al Noor"
    (root / "October 2026" / "21").mkdir(parents=True)
    (root / "Supplier bills").mkdir()
    make_client(session, root)
    make_client(session, tmp_path / "Other Restaurant", client_id="other-restaurant")
    app = create_app(Settings(_env_file=None, app_env="test"))
    log_in(app)
    app.dependency_overrides[get_session] = lambda: session
    app.dependency_overrides[get_enqueue_scan] = lambda: enqueued.append
    with TestClient(app) as test_client:
        yield test_client


def start(client: TestClient, **body: object) -> dict[str, object]:
    response = client.post("/runs", json={"client_id": CLIENT, **body})
    assert response.status_code == 202, response.text
    result: dict[str, object] = response.json()
    return result


def test_run_on_a_day_folder_takes_its_date(
    client: TestClient, session: Session, enqueued: list[str]
) -> None:
    body = start(client, folder="October 2026/21")

    assert (body["folder"], body["folder_date"], body["status"]) == (
        "October 2026/21", "2026-10-21", RunStatus.RUNNING
    )  # fmt: skip
    run = session.get_one(Run, body["run_id"])
    assert (run.client_id, run.direction) == (CLIENT, Direction.PURCHASE)
    assert enqueued == [body["run_id"]]


def test_run_on_a_month_folder_uses_the_month_end(client: TestClient) -> None:
    assert start(client, folder="October 2026")["folder_date"] == "2026-10-31"


def test_folder_without_a_date_has_none(client: TestClient) -> None:
    assert start(client, folder="Supplier bills")["folder_date"] is None


def test_date_confirmed_by_the_user_wins(client: TestClient) -> None:
    body = start(client, folder="Supplier bills", folder_date="2026-10-15")

    assert body["folder_date"] == str(date(2026, 10, 15))


def test_user_can_confirm_there_is_no_folder_date(client: TestClient) -> None:
    assert start(client, folder="October 2026/21", folder_date=None)["folder_date"] is None


def test_folder_names_without_a_year_get_the_most_recent_date(
    client: TestClient, tmp_path: Path
) -> None:
    from app.core.config import get_settings

    class FixedDay(Settings):
        def business_today(self) -> date:
            return date(2026, 10, 21)

    (tmp_path / "Cafe Al Noor" / "May" / "May 1").mkdir(parents=True)
    client.app.dependency_overrides[get_settings] = lambda: FixedDay(_env_file=None)  # type: ignore[attr-defined]

    assert start(client, folder="May/May 1")["folder_date"] == "2026-05-01"
    listing = client.get(f"/clients/{CLIENT}/folders", params={"path": "May"}).json()
    assert listing["folders"] == [{"name": "May 1", "path": "May/May 1", "date": "2026-05-01"}]


def test_whole_client_folder_can_be_run(client: TestClient) -> None:
    assert start(client)["folder"] == ""


@pytest.mark.parametrize("folder", ["../Other Restaurant", "/etc", "October 2026/../../x"])
def test_folders_outside_the_restaurant_are_refused(
    client: TestClient, enqueued: list[str], folder: str
) -> None:
    response = client.post("/runs", json={"client_id": CLIENT, "folder": folder})

    assert response.status_code == 404
    assert enqueued == []


def test_missing_folder_or_client_is_404(client: TestClient, enqueued: list[str]) -> None:
    missing_folder = client.post("/runs", json={"client_id": CLIENT, "folder": "December 2030"})
    missing_client = client.post("/runs", json={"client_id": "nobody", "folder": ""})

    assert (missing_folder.status_code, missing_client.status_code) == (404, 404)
    assert "folder not found" in missing_folder.json()["detail"]
    assert enqueued == []


# --- folder picker --------------------------------------------------------------------------


def test_clients_are_listed_for_the_picker(client: TestClient) -> None:
    listed = [(c["client_id"], c["name"]) for c in client.get("/clients").json()]

    assert listed == [("other-restaurant", "Test other-restaurant"), (CLIENT, f"Test {CLIENT}")]


def test_folders_are_browsed_level_by_level_with_their_dates(client: TestClient) -> None:
    top = client.get(f"/clients/{CLIENT}/folders").json()
    month = client.get(f"/clients/{CLIENT}/folders", params={"path": "October 2026"}).json()

    assert [(f["name"], f["date"]) for f in top["folders"]] == [
        ("October 2026", "2026-10-31"), ("Supplier bills", None)
    ]  # fmt: skip
    assert month["folders"] == [{"name": "21", "path": "October 2026/21", "date": "2026-10-21"}]


def test_browsing_outside_the_restaurant_is_refused(client: TestClient) -> None:
    response = client.get(f"/clients/{CLIENT}/folders", params={"path": "../Other Restaurant"})

    assert response.status_code == 404


# --- decision 92: the client's own TRNs -------------------------------------------------------


def test_an_admin_enters_the_clients_own_trns(client: TestClient, session: Session) -> None:
    from app.models import Client

    response = client.patch(
        f"/clients/{CLIENT}",
        json={"own_trns": ["100-2356-1430-0003", "100111222333003", " ", "100235614300003"]},
    )

    assert response.status_code == 200, response.text
    assert response.json()["own_trns"] == ["100235614300003", "100111222333003"]
    saved = session.query(Client).filter_by(client_id=CLIENT).one()
    assert saved.own_trns == ["100235614300003", "100111222333003"]
    assert client.patch(f"/clients/{CLIENT}", json={"own_trns": []}).json()["own_trns"] == []


def test_an_own_trn_must_be_15_digits(client: TestClient, session: Session) -> None:
    from app.models import Client

    response = client.patch(f"/clients/{CLIENT}", json={"own_trns": ["10023561430003"]})

    assert response.status_code == 422
    assert "15 digits" in response.json()["detail"]
    assert session.query(Client).filter_by(client_id=CLIENT).one().own_trns == []


def test_only_an_admin_enters_own_trns(client: TestClient) -> None:
    from app.domain.enums import Role

    log_in(client.app, Role.ACCOUNTANT)  # type: ignore[arg-type]

    assert client.patch(f"/clients/{CLIENT}", json={"own_trns": []}).status_code == 403


# --- decision 35: any client, any folder in the allowed places --------------------------


@pytest.fixture
def anywhere(session: Session, tmp_path: Path, enqueued: list[str]) -> Iterator[TestClient]:
    from app.api.runs import get_enqueue_scan

    (tmp_path / "mac" / "Invoice tests" / "May 5").mkdir(parents=True)
    (tmp_path / "mac" / "Invoice tests" / "May 5" / "bill.pdf").write_bytes(b"%PDF-1.4")
    make_client(session, tmp_path / "Cafe Al Noor")
    settings = Settings(_env_file=None, app_env="test", folder_places=[tmp_path / "mac"])
    app = create_app(settings)
    log_in(app)
    app.dependency_overrides[get_session] = lambda: session
    app.dependency_overrides[get_enqueue_scan] = lambda: enqueued.append
    from app.core.config import get_settings

    app.dependency_overrides[get_settings] = lambda: settings
    with TestClient(app) as test_client:
        yield test_client


def test_a_client_is_created_from_a_name(anywhere: TestClient) -> None:
    first = anywhere.post("/clients", json={"name": "Blue Sky Trading LLC"})
    second = anywhere.post("/clients", json={"name": "Blue Sky Trading LLC"})

    assert first.status_code == 201
    assert first.json() == {"client_id": "blue-sky-trading-llc", "name": "Blue Sky Trading LLC",
                            "line_grouping": "BY_ITEM", "expenses_sent_as": "EXPENSE",
                            "paid_through": None, "own_trns": [],
                            "send_mode": "ON_SEND"}  # fmt: skip  # new: held until Send (98)
    assert second.json()["client_id"] == "blue-sky-trading-llc-2"
    assert anywhere.post("/clients", json={"name": ""}).status_code == 422


def test_places_and_folders_can_be_browsed(anywhere: TestClient, tmp_path: Path) -> None:
    places = anywhere.get("/folders/places", params={"client_id": CLIENT}).json()
    listing = anywhere.get("/folders", params={"place": "p0", "path": "Invoice tests"}).json()

    assert [p["key"] for p in places] == ["client", "p0"]
    assert places[1]["path"] == str(tmp_path / "mac")
    assert listing["folders"] == [
        {"name": "May 5", "path": "Invoice tests/May 5", "date": "2026-05-05", "invoice_files": 1}
    ]
    assert listing["total_files"] == 1
    assert anywhere.get("/folders", params={"place": "p0", "path": ".."}).status_code == 404


def test_a_run_reads_from_the_place_it_was_picked_in(
    anywhere: TestClient, session: Session, tmp_path: Path
) -> None:
    new = anywhere.post("/clients", json={"name": "Blue Sky"}).json()["client_id"]

    response = anywhere.post(
        "/runs", json={"client_id": new, "place": "p0", "folder": "Invoice tests/May 5"}
    )

    assert response.status_code == 202, response.text
    run = session.get_one(Run, response.json()["run_id"])
    assert (run.root_path, run.folder) == (str(tmp_path / "mac"), "Invoice tests/May 5")
    assert response.json()["folder_date"] == "2026-05-05"


def test_a_client_without_a_folder_must_pick_a_place(anywhere: TestClient) -> None:
    new = anywhere.post("/clients", json={"name": "No Folder"}).json()["client_id"]

    assert anywhere.post("/runs", json={"client_id": new, "folder": ""}).status_code == 404


def test_the_worker_reads_a_run_from_its_place(
    anywhere: TestClient, session: Session, tmp_path: Path
) -> None:
    from app.workers.tasks import _client_root

    picked = anywhere.post("/runs", json={"client_id": CLIENT, "place": "p0", "folder": ""})
    own = anywhere.post("/runs", json={"client_id": CLIENT, "folder": ""})

    assert _client_root(session, session.get_one(Run, picked.json()["run_id"])) == tmp_path / "mac"
    assert _client_root(session, session.get_one(Run, own.json()["run_id"])) == (
        tmp_path / "Cafe Al Noor"
    )


def test_the_typical_time_per_file_is_offered_before_a_run(client: TestClient) -> None:
    response = client.get("/runs/typical-time")

    assert response.status_code == 200
    assert response.json() == {"typical_ms": None}  # nothing measured yet in this database


def test_a_run_is_stopped_and_resumed_from_the_workbench(
    client: TestClient, session: Session, enqueued: list[str]
) -> None:
    from app.api.runs import get_run_queue

    queued: list[tuple[str, ...]] = []

    class FakeQueue:
        def scan(self, run_id: str) -> None:
            queued.append(("scan", run_id))

        def ingest(self, run_id: str, path: str) -> None:
            queued.append(("ingest", path))

        def step(self, document_id: str, status: object) -> None:
            queued.append(("step", document_id))

    client.app.dependency_overrides[get_run_queue] = FakeQueue  # type: ignore[attr-defined]
    run_id = start(client, folder="October 2026/21")["run_id"]

    stopped = client.post(f"/runs/{run_id}/stop")
    again = client.post(f"/runs/{run_id}/stop")
    resumed = client.post(f"/runs/{run_id}/resume")

    assert (stopped.status_code, stopped.json()["status"]) == (200, "STOPPED")
    assert again.status_code == 409
    assert (resumed.status_code, resumed.json()["status"]) == (200, "RUNNING")
    assert queued == [("scan", run_id)]  # it had not been scanned yet


def test_force_stop_only_on_a_stopped_run_and_resume_clears_it(client: TestClient) -> None:
    from app.api.runs import get_run_queue

    class NoQueue:
        def scan(self, run_id: str) -> None: ...
        def ingest(self, run_id: str, path: str) -> None: ...
        def step(self, document_id: str, status: object) -> None: ...

    client.app.dependency_overrides[get_run_queue] = NoQueue  # type: ignore[attr-defined]
    run_id = start(client, folder="October 2026/21")["run_id"]

    too_early = client.post(f"/runs/{run_id}/force-stop")
    client.post(f"/runs/{run_id}/stop")
    forced = client.post(f"/runs/{run_id}/force-stop")
    resumed = client.post(f"/runs/{run_id}/resume")

    assert too_early.status_code == 409
    assert (forced.status_code, forced.json()["force_stop"]) == (200, True)
    assert resumed.json()["force_stop"] is False


def _listed(session: Session, run_id: object, names: dict[str, DocumentStatus | None]) -> Run:
    """The run's scan found `names` in its folder; each one taken in with its status (None: not
    yet)."""
    run = session.get_one(Run, run_id)
    run.files = [f"{run.folder}/{name}" for name in names]
    run.files_found = len(names)
    for path, status in zip(run.files, names.values(), strict=True):
        if status is not None:
            make_document(session, run_id=run.id, source_path=path, status=status)
    session.flush()
    return run


def test_a_run_left_for_another_screen_is_found_again(client: TestClient, session: Session) -> None:
    scanning = start(client, folder="Supplier bills")["run_id"]
    working = start(client, folder="October 2026/21")["run_id"]
    _listed(session, working, {"a.pdf": DocumentStatus.IN_REVIEW, "b.pdf": DocumentStatus.READ})
    session.get_one(Run, scanning).created_at -= timedelta(minutes=5)  # one transaction: same time
    name = session.scalars(select(Client.name).where(Client.client_id == CLIENT)).one()

    response = client.get("/runs/open")

    assert response.status_code == 200
    assert [
        (r["run_id"], r["client_name"], r["status"], r["state"], r["files_found"], r["settled"])
        for r in response.json()
    ] == [
        (working, name, "RUNNING", "processing", 2, 1),
        (scanning, name, "RUNNING", "scanning", 0, 0),
    ]  # newest first


def test_a_stopped_run_with_files_left_is_found_again(client: TestClient, session: Session) -> None:
    run_id = start(client, folder="October 2026/21")["run_id"]
    _listed(session, run_id, {"a.pdf": None})
    client.post(f"/runs/{run_id}/stop")

    assert [(r["run_id"], r["status"]) for r in client.get("/runs/open").json()] == [
        (run_id, "STOPPED")
    ]


def test_finished_failed_and_old_runs_are_not_offered(client: TestClient, session: Session) -> None:
    finished = start(client, folder="October 2026/21")["run_id"]
    _listed(session, finished, {"a.pdf": DocumentStatus.IN_REVIEW, "b.pdf": DocumentStatus.FAILED})
    failed = session.get_one(Run, start(client, folder="October 2026")["run_id"])
    failed.status = RunStatus.FAILED
    old = session.get_one(Run, start(client, folder="Supplier bills")["run_id"])
    old.created_at = datetime.now(UTC) - timedelta(days=3)
    session.flush()

    assert client.get("/runs/open").json() == []


def test_a_folder_run_for_one_outlet_keeps_it_and_one_without_chooses_on_each(
    client: TestClient, session: Session
) -> None:
    session.add_all([
        Outlet(client_id=CLIENT, provider=AccountingProvider.MANUAL, external_id="o-head",
               name="Head Office", is_primary=True),
        Outlet(client_id=CLIENT, provider=AccountingProvider.MANUAL, external_id="o-marina",
               name="Marina"),
    ])  # fmt: skip
    session.flush()

    marina = start(client, folder="Supplier bills", outlet="o-marina")
    mixed = start(client, folder="Supplier bills")
    closed = client.post("/runs", json={"client_id": CLIENT, "folder": "", "outlet": "o-gone"})

    assert (marina["outlet"], mixed["outlet"], closed.status_code) == ("o-marina", None, 422)
