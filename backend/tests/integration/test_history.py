"""Who did what to a document, and when (decision 115): built from the status log, the run and
who pressed Send; nothing stored again. All names and values are made up."""

from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any

import pytest
from sqlalchemy import event, select
from sqlalchemy.engine import Engine
from sqlalchemy.orm import Session

from app.domain.enums import DocumentStatus as S
from app.domain.enums import Role
from app.domain.state_machine import transition
from app.models import AuditLog, Document, Outbox, Run, User
from app.services.history import Entry, Event, history, who_did
from tests.integration.factories import CLIENT, make_client, make_document

pytestmark = pytest.mark.integration

START = datetime(2026, 12, 2, 12, 45, tzinfo=UTC)
EVA = "eva@made-up.test"
IRA = "ira@made-up.test"


@pytest.fixture
def staff(session: Session) -> None:
    for email, name in ((EVA, "Eva"), (IRA, "Ira")):
        session.add(User(email=email, name=name, role=Role.ACCOUNTANT, password_hash="x"))
    session.flush()


def started_by(session: Session, actor: str | None) -> Document:
    document = make_document(session)
    run = session.get(Run, document.run_id)
    assert run is not None
    run.created_by, run.created_at = actor, START
    session.flush()
    return document


def step(session: Session, document: Document, target: S, actor: str, minutes: int,
         **extra: Any) -> None:  # fmt: skip
    """A status change at START + minutes (a test runs in one transaction: one clock)."""
    transition(session, document, target, actor=actor, **extra)
    row = session.scalars(
        select(AuditLog).where(AuditLog.document_id == document.id).order_by(AuditLog.id.desc())
    ).first()
    assert row is not None
    row.created_at = START + timedelta(minutes=minutes)
    session.flush()


def read(session: Session, document: Document, minutes: int = 2) -> None:
    reading = [(S.READ, "system:read"), (S.EXTRACTED, "system:extract"),
               (S.VERIFIED, "system:verify"), (S.IN_REVIEW, "system:verify")]  # fmt: skip
    for target, actor in reading:
        step(session, document, target, actor, minutes)


def sent(session: Session, document: Document, by: str | None, minutes: int) -> Outbox:
    outbox = Outbox(client_id=CLIENT, document_id=document.id, released_by=by,
                    released_at=START + timedelta(minutes=minutes) if by else None)  # fmt: skip
    session.add(outbox)
    session.flush()
    return outbox


def events(entries: list[Entry]) -> list[tuple[Event, str | None]]:
    return [(e.event, e.by) for e in entries]


@pytest.mark.usefixtures("staff")
def test_two_people_each_shown_by_name_for_what_they_did(session: Session) -> None:
    document = started_by(session, EVA)
    read(session, document)
    step(session, document, S.APPROVED, IRA, 60)
    sent(session, document, IRA, 61)
    step(session, document, S.POSTING, "system:posting", 62)
    step(session, document, S.POSTED, "system:posting", 62, details={"arrived_as": "draft"})

    entries = history(session, document)

    assert events(entries) == [
        (Event.RUN_STARTED, "Eva"),
        (Event.READ, None),  # the four reading steps: one line, by Clearbook
        (Event.APPROVED, "Ira"),
        (Event.SENT, "Ira"),
        (Event.POSTED, None),
    ]
    assert entries[0].at == START and entries[-1].arrived_as == "draft"
    who = who_did(session, [document])[document.id]
    assert (who.approved_by, who.sent_by) == ("Ira", "Ira")


@pytest.mark.usefixtures("staff")
def test_reasons_are_kept_for_undo_refusal_send_back_and_reject(session: Session) -> None:
    document = started_by(session, EVA)
    read(session, document)
    step(session, document, S.APPROVED, IRA, 10)
    step(session, document, S.IN_REVIEW, IRA, 11, reason="approval undone before sending")
    step(session, document, S.APPROVED, EVA, 12)
    step(session, document, S.POSTING, "system:posting", 13)
    step(session, document, S.POST_ERROR, "system:posting", 13, reason="made-up refusal")
    step(session, document, S.IN_REVIEW, "system:posting", 13)
    step(session, document, S.REJECTED, IRA, 20, reason="DUPLICATE")
    step(session, document, S.IN_REVIEW, EVA, 21, reason="brought back")

    entries = history(session, document)

    assert [(e.event, e.by, e.reason) for e in entries[2:]] == [
        (Event.APPROVED, "Ira", None),
        (Event.APPROVAL_UNDONE, "Ira", "approval undone before sending"),
        (Event.APPROVED, "Eva", None),
        (Event.SEND_FAILED, None, "made-up refusal"),  # back in review: shown with it
        (Event.REJECTED, "Ira", "DUPLICATE"),
        (Event.BROUGHT_BACK, "Eva", "brought back"),
    ]
    assert who_did(session, [document])[document.id].approved_by == "Eva"  # the latest


@pytest.mark.usefixtures("staff")
def test_a_person_sending_a_failed_send_back_is_named(session: Session) -> None:
    document = started_by(session, None)  # a run with no person (older ones): no line
    read(session, document)
    step(session, document, S.APPROVED, IRA, 10)
    step(session, document, S.POSTING, "system:posting", 11)
    step(session, document, S.POST_ERROR, EVA, 12, reason="sent back to review")
    step(session, document, S.IN_REVIEW, EVA, 12)

    assert events(history(session, document)) == [
        (Event.READ, None), (Event.APPROVED, "Ira"), (Event.SENT_BACK, "Eva"),
    ]  # fmt: skip


@pytest.mark.usefixtures("staff")
def test_reading_again_parking_and_deleted_there(session: Session) -> None:
    document = started_by(session, EVA)
    step(session, document, S.FAILED, "system:read", 1, reason="made-up unreadable")
    step(session, document, S.CAPTURED, IRA, 5)
    read(session, document, 6)
    step(session, document, S.NON_POSTABLE, EVA, 7, reason="marked non-postable in review")
    step(session, document, S.IN_REVIEW, EVA, 8, reason="type changed to bill in review")
    step(session, document, S.APPROVED, IRA, 9)
    step(session, document, S.POSTING, "system:posting", 10)
    step(session, document, S.POSTED, "system:posting", 10)
    step(session, document, S.IN_REVIEW, "system:recheck", 30, reason="deleted in Zoho Books")

    assert events(history(session, document)) == [
        (Event.RUN_STARTED, "Eva"),
        (Event.READ_FAILED, None),
        (Event.READ_AGAIN, "Ira"),
        (Event.READ, None),
        (Event.PARKED, "Eva"),
        (Event.UNPARKED, "Eva"),
        (Event.APPROVED, "Ira"),
        (Event.POSTED, None),
        (Event.DELETED_THERE, None),
    ]


@pytest.mark.usefixtures("staff")
def test_an_address_that_is_no_longer_a_user_is_shown_as_it_is(session: Session) -> None:
    document = started_by(session, "gone@made-up.test")
    read(session, document)
    step(session, document, S.APPROVED, "Gone@Made-Up.test", 10)  # names match without case

    entries = history(session, document)

    assert (entries[0].by, entries[2].by) == ("gone@made-up.test", "Gone@Made-Up.test")


@pytest.mark.usefixtures("staff")
def test_sent_straight_away_names_nobody_for_send(session: Session) -> None:
    document = started_by(session, EVA)
    read(session, document)
    step(session, document, S.APPROVED, IRA, 10)
    sent(session, document, None, 0)  # sent after approval, no Send pressed

    assert Event.SENT not in [e.event for e in history(session, document)]
    who = who_did(session, [document])[document.id]
    assert (who.approved_by, who.sent_by) == ("Ira", None)


@pytest.mark.usefixtures("staff")
def test_a_page_of_rows_takes_three_queries_whatever_its_size(
    session: Session, migrated_engine: Engine
) -> None:
    documents = []
    for n in range(12):
        document = started_by(session, EVA)
        read(session, document)
        step(session, document, S.APPROVED, IRA if n % 2 else EVA, 10)
        sent(session, document, IRA, 11)
        documents.append(document)
    statements: list[str] = []

    def count(*args: Any) -> None:
        statements.append(str(args[2]))

    event.listen(migrated_engine, "before_cursor_execute", count)
    try:
        who = who_did(session, documents)
    finally:
        event.remove(migrated_engine, "before_cursor_execute", count)

    assert len(statements) == 3  # names, approvals, sends
    assert [who[d.id].approved_by for d in documents] == ["Eva", "Ira"] * 6
    assert {who[d.id].sent_by for d in documents} == {"Ira"}
    assert who_did(session, []) == {}


@pytest.mark.usefixtures("staff")
def test_the_document_api_gives_its_history_and_who(session: Session, tmp_path: Path) -> None:
    from fastapi.testclient import TestClient

    from app.core.config import get_settings
    from app.core.db import get_session
    from app.main import create_app
    from tests.integration.test_xero_connection import SETTINGS
    from tests.login import log_in

    make_client(session, tmp_path / "inbox")
    document = started_by(session, EVA)
    read(session, document)
    step(session, document, S.APPROVED, IRA, 60)
    sent(session, document, IRA, 61)
    app = create_app(SETTINGS)
    log_in(app)
    app.dependency_overrides[get_session] = lambda: session
    app.dependency_overrides[get_settings] = lambda: SETTINGS
    with TestClient(app) as api:
        detail = api.get(f"/documents/{document.id}").json()

    assert [(h["event"], h["by"]) for h in detail["history"]] == [
        ("run_started", "Eva"), ("read", None), ("approved", "Ira"), ("sent", "Ira"),
    ]  # fmt: skip
    assert detail["history"][0]["at"].startswith("2026-12-02T12:45")
    assert (detail["approved_by"], detail["sent_by"]) == ("Ira", "Ira")
