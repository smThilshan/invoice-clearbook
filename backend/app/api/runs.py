"""Runs: process a folder the user picked in an allowed place (decisions 25, 35), one uploaded
from their own computer (decision 78), or one on SharePoint (decision 83). Behind the login
(decision 71).
"""

import uuid
from collections.abc import Callable
from datetime import UTC, date, datetime
from pathlib import PurePosixPath
from typing import Annotated, Protocol

from fastapi import APIRouter, Depends, File, Form, HTTPException, UploadFile, status
from pydantic import BaseModel, Field, TypeAdapter, ValidationError
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.api.auth import UserDep
from app.api.sharepoint import MicrosoftDep
from app.core.config import Settings, get_settings
from app.core.db import get_session
from app.domain.enums import DocumentStatus, DocumentType
from app.models import Client, Run, RunStatus
from app.pipeline.folders import InboxError
from app.pipeline.outlets import OutletError, outlet_for_run
from app.services.clients import get_client
from app.services.places import find_place
from app.services.runs import (
    FROM_FOLDER,
    RunControlError,
    RunState,
    Step,
    force_stop_run,
    open_runs,
    resume_run,
    run_progress,
    start_run,
    stop_run,
    typical_work_ms,
)
from app.services.sharepoint import SharePointError
from app.services.sharepoint_runs import start_sharepoint_run
from app.services.timings import StepTimings
from app.services.uploads import UploadedFile, UploadError, start_upload_run

router = APIRouter(prefix="/runs", tags=["runs"])


_OUTLET_HELP = (
    "Decision 108: the outlet (its code, GET /clients/{id}/accounting) every document of the run "
    "belongs to; null = chosen on each document"
)


class RunCreate(BaseModel):
    client_id: str
    place: str | None = Field(
        default=None,
        description="Where the folder was picked (GET /folders/places); left out: the "
        "client's own folder (decision 35)",
    )
    folder: str = Field(default="", description="Inside the place; '' = all of it")
    folder_date: date | None = Field(
        default=None,
        description="Confirmed on the Run screen; null = no folder date. "
        "Left out: read from the folder name.",
    )
    outlet: str | None = Field(default=None, description=_OUTLET_HELP)


class RunAccepted(BaseModel):
    run_id: uuid.UUID
    status: RunStatus
    folder: str
    folder_date: date | None
    outlet: str | None = None  # every document's outlet (decision 108); None = chosen on each


class StepTimingsOut(BaseModel):
    """Milliseconds per step (task 4.9); null = not measured or not run yet."""

    waiting_ms: int | None
    read_ms: int | None
    extract_ms: int | None
    coding_ms: int | None
    checks_ms: int | None
    total_ms: int | None

    @classmethod
    def of(cls, timings: StepTimings | None) -> "StepTimingsOut | None":
        return cls.model_validate(timings, from_attributes=True) if timings else None


class FileStatus(BaseModel):
    file: str  # path inside the selected folder
    status: str  # a document status, or QUEUED (not ingested yet)
    document_id: uuid.UUID | None
    document_type: DocumentType | None
    pages: int | None
    failure_reason: str | None
    from_earlier_run: bool
    timings: StepTimingsOut | None
    step: Step  # where the file is now (task 4.14)
    step_since: datetime | None  # when the current step started; null when not working
    queue_position: int | None  # waiting for the AI: 1 = next


class RunProgressOut(BaseModel):
    run_id: uuid.UUID
    client_id: str
    folder: str
    folder_date: date | None
    status: RunStatus
    failure_reason: str | None
    state: RunState
    created_at: datetime
    files_found: int
    counts: dict[str, int]
    files: list[FileStatus]
    typical_ms: int | None  # recent work time per file (for time left); null when finished
    force_stop: bool  # force stop asked: the read under way is being abandoned (task 4.20)
    server_time: datetime  # so the screen's timers use the server's clock
    # Decision 83: a SharePoint folder (its path there), fetched before the run reads it.
    sharepoint_path: str | None
    fetched: int | None  # files fetched so far; null = nothing to fetch
    fetch_total: int | None  # files to fetch; null = not listed yet


class TypicalTime(BaseModel):
    typical_ms: int | None  # recent work time per file; null before any file was measured


class OpenRun(BaseModel):
    """A run with files not settled yet, for finding it again from the Run screen."""

    run_id: uuid.UUID
    client_id: str
    client_name: str
    folder: str
    status: RunStatus  # RUNNING or STOPPED
    state: RunState
    created_at: datetime
    files_found: int
    settled: int  # files in review, parked, failed or duplicate


@router.get("/open")
def get_open_runs(session: Annotated[Session, Depends(get_session)]) -> list[OpenRun]:
    """Runs still going or stopped part way, newest first (only recent ones)."""
    progress = open_runs(session, now=datetime.now(UTC))
    ids = {p.run.client_id for p in progress}
    rows = session.execute(select(Client.client_id, Client.name).where(Client.client_id.in_(ids)))
    names: dict[str, str] = {row.client_id: row.name for row in rows}
    return [
        OpenRun(
            run_id=p.run.id,
            client_id=p.run.client_id,
            client_name=names.get(p.run.client_id, p.run.client_id),
            folder=p.run.folder,
            status=p.status,
            state=p.state,
            created_at=p.run.created_at,
            files_found=p.run.files_found,
            settled=p.settled,
        )
        for p in progress
    ]


@router.get("/typical-time")
def get_typical_time(session: Annotated[Session, Depends(get_session)]) -> TypicalTime:
    """For "about 30 min" on the Run screen before a run starts (task 4.17)."""
    return TypicalTime(typical_ms=typical_work_ms(session))


def get_enqueue_scan() -> Callable[[str], object]:
    from app.workers.tasks import scan_run  # imported lazily: the API does not need a worker

    return scan_run.delay


@router.post("", status_code=status.HTTP_202_ACCEPTED)
def create_run(
    body: RunCreate,
    session: Annotated[Session, Depends(get_session)],
    settings: Annotated[Settings, Depends(get_settings)],
    enqueue_scan: Annotated[Callable[[str], object], Depends(get_enqueue_scan)],
) -> RunAccepted:
    client = get_client(session, body.client_id)
    if client is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "organization or business not found")
    try:
        folder_date = body.folder_date if "folder_date" in body.model_fields_set else FROM_FOLDER
        root = find_place(settings, client, body.place).path if body.place else None
        outlet = _outlet(session, client, body.outlet)
        run = start_run(session, client=client, root=root, folder=body.folder,
                        folder_date=folder_date, today=settings.business_today())  # fmt: skip
        run.outlet = outlet
        session.commit()
    except InboxError as exc:
        session.rollback()
        raise HTTPException(status.HTTP_404_NOT_FOUND, str(exc)) from exc

    enqueue_scan(str(run.id))  # after commit, so the worker always finds the run
    return _accepted(run)


class UploadAccepted(RunAccepted):
    files: int  # invoice files saved and run
    skipped: list[str]  # not invoice files (or unsafe or repeated paths): not run


UNPROCESSABLE = status.HTTP_422_UNPROCESSABLE_CONTENT
_PATHS = TypeAdapter(list[str])
_PATHS_HELP = "JSON list: each file's path inside the chosen folder, in the order of `files`"
_DATE_HELP = "Confirmed on the Run screen; left out = no folder date"


@router.post("/upload", status_code=status.HTTP_202_ACCEPTED)
def upload_run(
    client_id: Annotated[str, Form()],
    paths: Annotated[str, Form(description=_PATHS_HELP)],
    files: Annotated[list[UploadFile], File()],
    session: Annotated[Session, Depends(get_session)],
    settings: Annotated[Settings, Depends(get_settings)],
    enqueue_scan: Annotated[Callable[[str], object], Depends(get_enqueue_scan)],
    user: UserDep,
    folder_date: Annotated[date | None, Form(description=_DATE_HELP)] = None,
    outlet: Annotated[str | None, Form(description=_OUTLET_HELP)] = None,
) -> UploadAccepted:
    """A folder (or files) chosen on the user's own computer, run like any folder (decision 78)."""
    client = get_client(session, client_id)
    if client is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "organization or business not found")
    try:
        names = _PATHS.validate_json(paths)
    except ValidationError as exc:
        raise HTTPException(UNPROCESSABLE, "paths: a JSON list of text") from exc
    if len(names) != len(files):
        raise HTTPException(UNPROCESSABLE, "one path per file")
    uploaded = [
        UploadedFile(name, file.file, file.size or 0)
        for name, file in zip(names, files, strict=True)
    ]
    chosen = _outlet(session, client, outlet)  # checked before any file is saved
    try:
        result = start_upload_run(session, settings, client=client, files=uploaded,
                                  folder_date=folder_date, created_by=user.email)  # fmt: skip
        result.run.outlet = chosen
        session.commit()
    except UploadError as exc:
        session.rollback()
        raise HTTPException(UNPROCESSABLE, str(exc)) from exc

    enqueue_scan(str(result.run.id))  # after commit, so the worker always finds the run
    run = result.run
    return UploadAccepted(**_accepted(run).model_dump(), files=result.files,
                          skipped=result.skipped)  # fmt: skip


class SharePointRunCreate(BaseModel):
    client_id: str
    drive_id: str = Field(description="The folder, as GET /sharepoint/folder names it")
    item_id: str
    folder_date: date | None = Field(
        default=None,
        description="Confirmed on the Run screen; null = no folder date. "
        "Left out: read from the folder's path on SharePoint.",
    )
    outlet: str | None = Field(default=None, description=_OUTLET_HELP)


@router.post("/sharepoint", status_code=status.HTTP_202_ACCEPTED)
def sharepoint_run(
    body: SharePointRunCreate,
    session: Annotated[Session, Depends(get_session)],
    settings: Annotated[Settings, Depends(get_settings)],
    enqueue_scan: Annotated[Callable[[str], object], Depends(get_enqueue_scan)],
    microsoft: MicrosoftDep,
    user: UserDep,
) -> RunAccepted:
    """A SharePoint folder, sub-folders included (decision 83): the worker fetches its invoice
    files (read only), then runs them like any folder. Progress: GET /runs/{id}."""
    client = get_client(session, body.client_id)
    if client is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "organization or business not found")
    folder_date = body.folder_date if "folder_date" in body.model_fields_set else FROM_FOLDER
    outlet = _outlet(session, client, body.outlet)
    try:
        run = start_sharepoint_run(session, settings, client=client, drive_id=body.drive_id,
                                   item_id=body.item_id, folder_date=folder_date,
                                   created_by=user.email, microsoft=microsoft)  # fmt: skip
        run.outlet = outlet
        session.commit()
    except SharePointError as exc:
        session.commit()  # a renewed sign-in is kept; no run was made
        raise HTTPException(status.HTTP_409_CONFLICT, str(exc)) from exc

    enqueue_scan(str(run.id))  # after commit, so the worker always finds the run
    return _accepted(run)


def _outlet(session: Session, client: Client, outlet: str | None) -> str | None:
    try:
        return outlet_for_run(session, client_id=client.client_id,
                              provider=client.accounting_provider, outlet=outlet)  # fmt: skip
    except OutletError as exc:
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_CONTENT, str(exc)) from exc


def _accepted(run: Run) -> RunAccepted:
    return RunAccepted(run_id=run.id, status=run.status, folder=run.folder,
                       folder_date=run.folder_date, outlet=run.outlet)  # fmt: skip


@router.get("/{run_id}")
def get_run(run_id: uuid.UUID, session: Annotated[Session, Depends(get_session)]) -> RunProgressOut:
    """Live progress, per file the scan found."""
    return _progress_out(session, _found_run(session, run_id))


class RunQueue(Protocol):
    """Where a resumed run's work is queued (the worker; a fake in tests)."""

    def scan(self, run_id: str) -> object: ...
    def ingest(self, run_id: str, path: str) -> object: ...
    def step(self, document_id: str, status: DocumentStatus) -> object: ...


class _WorkerQueue:
    def scan(self, run_id: str) -> object:
        from app.workers.tasks import scan_run  # imported lazily: the API does not need a worker

        return scan_run.delay(run_id)

    def ingest(self, run_id: str, path: str) -> object:
        from app.workers.tasks import ingest_file

        return ingest_file.delay(run_id, path)

    def step(self, document_id: str, status: DocumentStatus) -> object:
        from app.workers.tasks import enqueue_next

        return enqueue_next(document_id, status)


def get_run_queue() -> RunQueue:
    return _WorkerQueue()


@router.post("/{run_id}/stop")
def stop(run_id: uuid.UUID, session: Annotated[Session, Depends(get_session)]) -> RunProgressOut:
    """Stop a running run (task 4.19): files not started stay as they are; a step already
    running finishes first. 409 if the run is not running."""
    run = _found_run(session, run_id, for_update=True)
    try:
        stop_run(run)
    except RunControlError as exc:
        raise HTTPException(status.HTTP_409_CONFLICT, str(exc)) from exc
    session.commit()
    return _progress_out(session, run)


@router.post("/{run_id}/force-stop")
def force_stop(
    run_id: uuid.UUID, session: Annotated[Session, Depends(get_session)]
) -> RunProgressOut:
    """Abandon the model read still under way in a stopped run, within a few seconds (task
    4.20). 409 if the run is not stopped."""
    run = _found_run(session, run_id, for_update=True)
    try:
        force_stop_run(run)
    except RunControlError as exc:
        raise HTTPException(status.HTTP_409_CONFLICT, str(exc)) from exc
    session.commit()
    return _progress_out(session, run)


@router.post("/{run_id}/resume")
def resume(
    run_id: uuid.UUID,
    session: Annotated[Session, Depends(get_session)],
    queue: Annotated[RunQueue, Depends(get_run_queue)],
) -> RunProgressOut:
    """Continue a stopped run from where each file is. 409 if the run is not stopped."""
    run = _found_run(session, run_id, for_update=True)
    try:
        plan = resume_run(session, run)
    except RunControlError as exc:
        raise HTTPException(status.HTTP_409_CONFLICT, str(exc)) from exc
    session.commit()  # before queueing: the worker must see the run running again
    if plan.scan:
        queue.scan(str(run.id))
    for path in plan.ingest:
        queue.ingest(str(run.id), path)
    for document_id, document_status in plan.steps:
        queue.step(str(document_id), document_status)
    return _progress_out(session, run)


def _found_run(session: Session, run_id: uuid.UUID, *, for_update: bool = False) -> Run:
    run = session.get(Run, run_id, with_for_update=for_update)
    if run is None or get_client(session, run.client_id) is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "run not found")
    return run


def _progress_out(session: Session, run: Run) -> RunProgressOut:
    progress = run_progress(session, run)
    return RunProgressOut(
        run_id=run.id,
        client_id=run.client_id,
        folder=run.folder,
        folder_date=run.folder_date,
        status=progress.status,
        failure_reason=run.failure_reason,
        state=progress.state,
        created_at=run.created_at,
        files_found=len(progress.files),
        counts=progress.counts,
        typical_ms=progress.typical_ms,
        force_stop=run.force_stop,
        server_time=datetime.now(UTC),
        sharepoint_path=run.remote.get("path") if run.remote else None,
        fetched=run.fetched,
        fetch_total=run.fetch_total,
        files=[
            FileStatus(
                file=_inside(run.folder, f.path),
                status=f.status_label,
                document_id=f.document_id,
                document_type=f.document_type,
                pages=f.page_count,
                failure_reason=f.failure_reason,
                from_earlier_run=f.from_earlier_run,
                timings=StepTimingsOut.of(f.timings),
                step=f.step,
                step_since=f.step_since,
                queue_position=f.queue_position,
            )
            for f in progress.files
        ],
    )


def _inside(folder: str, path: str) -> str:
    """'October 2026/21/inv.pdf' shown as '21/inv.pdf' for a run on 'October 2026'."""
    full = PurePosixPath(path)
    return full.relative_to(folder).as_posix() if folder else full.as_posix()
