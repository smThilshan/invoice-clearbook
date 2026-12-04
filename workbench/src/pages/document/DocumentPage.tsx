import {
  ArrowLeft,
  BookmarkCheck,
  BookmarkPlus,
  ChevronLeft,
  ChevronRight,
  CircleCheck,
  ExternalLink,
  LoaderCircle,
  RefreshCw,
  RotateCcw,
  Trash2,
  TriangleAlert,
  Undo2,
} from "lucide-react";
import { type ReactNode, useCallback, useEffect, useState } from "react";
import {
  Link,
  useBlocker,
  useLocation,
  useNavigate,
  useParams,
} from "react-router";

import {
  type CodingOptions,
  type DocumentDetail,
  type DocumentStatus,
  type Sending,
} from "@/api/client";
import {
  useAccounting,
  useAnswerKey,
  useApproveDocument,
  useClients,
  useCodingOptions,
  useDeleteDocument,
  useDocument,
  useLocate,
  useMarkCorrect,
  useReextractDocument,
  useRestoreDocument,
  useReopenDeleted,
  useSendAgain,
  useUndoApproval,
  useSendBack,
  useUpdateDocument,
} from "@/api/queries";
import { ErrorAlert } from "@/components/ErrorAlert";
import { PageContainer } from "@/components/PageHeader";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import {
  formatDate,
  formatDateTime,
  QUEUE_LABELS,
  statusLabel,
  TYPE_LABELS,
  WORKING,
} from "@/lib/labels";
import {
  neighbours,
  type ReviewContext,
  reviewContext,
} from "@/lib/reviewList";
import { arrivalNote } from "@/lib/arrival";
import { formatDuration, workMs } from "@/lib/timings";
import { usePageTitle } from "@/lib/usePageTitle";

import { DocumentHistory } from "./DocumentHistory";
import { FIELD_LABELS, toInvoiceInput } from "./formModel";
import { type Highlight, PageViewer } from "./PageViewer";
import { RejectDialog } from "./RejectDialog";
import { type FieldTarget, ReviewForm, type ReviewSubmit } from "./ReviewForm";

/** Documents the accountant may still change (the backend enforces the same). */
const EDITABLE: ReadonlySet<DocumentStatus> = new Set([
  "IN_REVIEW",
  "NON_POSTABLE",
]);

/** One document: its pages on the left, the review form on the right (task 4.5). */
export function DocumentPage() {
  const { documentId = "" } = useParams();
  const document = useDocument(documentId);
  const options = useCodingOptions(document.data?.client_id);
  const linesNote = useLinesNote(document.data?.client_id ?? "");
  const expensesTo = useExpensesTo(document.data?.client_id ?? "");
  const save = useUpdateDocument();
  const approve = useApproveDocument();
  const reextract = useReextractDocument();
  const navigate = useNavigate();
  const [dirty, setDirty] = useState(false);
  const onDirtyChange = useCallback((next: boolean) => setDirty(next), []);
  useUnsavedChangesGuard(dirty);
  const [target, setTarget] = useState<FieldTarget | null>(null);
  const onTarget = useCallback(
    (next: FieldTarget | null) => setTarget(next),
    [],
  );
  const located = useLocate(documentId, target);
  const context = reviewContext(useLocation().state);
  const { previous, next, position, total } = neighbours(context, documentId);
  usePageTitle(document.data ? `Review · ${document.data.file}` : "Review");

  // Back returns to the list this review was opened from; a direct link goes to the client's
  // queue instead of leaving the Workbench (task 4.15).
  const listAddress = (clientId?: string) =>
    context?.from ??
    (clientId ? `/queue?client=${encodeURIComponent(clientId)}` : "/queue");
  const open = (id: string, flash?: string) =>
    void navigate(`/documents/${id}`, {
      state: { ...(context as ReviewContext), flash },
    });

  if (document.isPending) {
    return (
      <PageContainer>
        <Skeleton className="h-96 w-full" />
      </PageContainer>
    );
  }
  if (document.isError) {
    return (
      <PageContainer className="space-y-4">
        <ErrorAlert
          title="This document could not be loaded"
          error={document.error}
        />
        <BackButton onBack={() => void navigate(listAddress())} />
      </PageContainer>
    );
  }

  const doc = document.data;
  const editable = EDITABLE.has(doc.status);
  const reading = WORKING.has(doc.status);

  function approveAndContinue() {
    approve.mutate(
      { id: doc.document_id, body: null },
      {
        onSuccess: (approved) => {
          const flash =
            approved.sending?.state === "held"
              ? `Approved, waiting for Send: ${doc.file}`
              : `Approved: ${doc.file}`;
          if (next) open(next, flash);
          else void navigate(listAddress(doc.client_id), { state: { flash } });
        },
      },
    );
  }

  function onSave({ values, confirmed }: ReviewSubmit) {
    save.mutate({
      id: doc.document_id,
      body: { invoice: toInvoiceInput(values), confirmed },
    });
  }

  return (
    <PageContainer className="flex flex-col gap-4">
      <Header
        document={doc}
        onBack={() => void navigate(listAddress(doc.client_id))}
        onPrevious={previous ? () => open(previous) : undefined}
        onNext={next ? () => open(next) : undefined}
        position={position && total ? `${position} of ${total}` : null}
      />
      {context?.flash && (
        <p
          role="status"
          aria-label="Done"
          className="flex items-center gap-2 text-sm font-medium text-success"
        >
          <CircleCheck className="size-4" aria-hidden />
          {context.flash}
        </p>
      )}
      {doc.status === "REJECTED" ? (
        <RejectedActions
          document={doc}
          onDeleted={() =>
            void navigate(listAddress(doc.client_id), {
              state: { flash: `Deleted permanently: ${doc.file}` },
            })
          }
        />
      ) : reading ? (
        <p
          role="status"
          aria-label="Reading again"
          className="flex items-center gap-2 text-sm font-medium"
        >
          <LoaderCircle className="size-4 animate-spin" aria-hidden />
          The AI is reading this document again. The new results show here by
          themselves (about half a minute).
        </p>
      ) : (
        !editable && (
          <p className="text-sm text-muted-foreground">
            This document is {statusLabel(doc.status).toLowerCase()}: it can no
            longer be changed here.
          </p>
        )
      )}
      {save.isError && <ErrorAlert title="Not saved" error={save.error} />}
      {approve.isError && (
        <ErrorAlert title="Not approved" error={approve.error} />
      )}
      {reextract.isError && (
        <ErrorAlert title="Not read again" error={reextract.error} />
      )}
      {doc.status === "IN_REVIEW" && doc.failure_reason && (
        // Sent back by posting (task 5.1): the reason says what to change before approving again.
        <Alert variant="destructive">
          <Undo2 aria-hidden />
          <AlertTitle>Sent back: not posted</AlertTitle>
          <AlertDescription>{doc.failure_reason}</AlertDescription>
        </Alert>
      )}
      {doc.sending?.state === "failed" && <SendFailed document={doc} />}
      {doc.sending && doc.sending.state !== "failed" && (
        <SendingStatus document={doc} />
      )}
      <History document={doc} />
      {save.isSuccess && !save.isPending && (
        <p role="status" className="text-sm text-muted-foreground">
          Saved and checked again
          {doc.queue ? `: now ${QUEUE_LABELS[doc.queue]}` : ""}.
        </p>
      )}
      <div className="grid items-start gap-5 xl:grid-cols-[minmax(0,1.1fr)_minmax(420px,0.9fr)]">
        <section
          aria-label="Source document"
          className="flex min-h-[50vh] flex-col rounded-xl border bg-background p-3 shadow-sm xl:sticky xl:top-20 xl:h-[calc(100vh-12rem)]"
        >
          <h3 className="mb-3 px-1 text-sm font-semibold">Source document</h3>
          <PageViewer
            documentId={doc.document_id}
            pageCount={doc.page_count ?? 0}
            highlight={highlightFor(
              target,
              located.data?.places,
              located.isFetching,
            )}
          />
        </section>
        {/* A new server version (after saving) starts a fresh form with its values. */}
        <ReviewForm
          key={doc.updated_at}
          document={doc}
          options={options.data}
          editable={editable}
          saving={save.isPending}
          onSave={onSave}
          onDirtyChange={onDirtyChange}
          onTarget={onTarget}
          linesNote={editable ? linesNote : undefined}
          expensesTo={expensesTo}
          actions={
            editable && (
              <>
                {doc.status === "IN_REVIEW" && (
                  <>
                    <ApproveButton
                      blockedBy={
                        dirty
                          ? "Save your changes first"
                          : doc.errors > 0
                            ? "Fix the errors first"
                            : doc.choices > 0
                              ? choiceFirst(doc)
                              : null
                      }
                      pending={approve.isPending}
                      label={next ? "Approve & next" : "Approve"}
                      onApprove={approveAndContinue}
                      note={finalNote(doc, expensesTo, options.data)}
                    />
                    <RejectDialog documentId={doc.document_id} />
                  </>
                )}
                <Button
                  type="button"
                  variant="outline"
                  disabled={reextract.isPending || approve.isPending}
                  onClick={() => {
                    const sure = window.confirm(
                      `Read "${doc.file}" again with the AI?\n\nThe AI reads it again from the start. Your changes on this document will be replaced.`,
                    );
                    if (sure) {
                      setDirty(false); // the edits are being replaced on purpose
                      reextract.mutate({ id: doc.document_id, body: null });
                    }
                  }}
                >
                  <RefreshCw aria-hidden />
                  {reextract.isPending ? "Sending…" : "Read again with AI"}
                </Button>
                <AnswerKeyButton
                  documentId={doc.document_id}
                  updatedAt={doc.updated_at}
                  blockedBy={dirty ? "Save your changes first" : null}
                />
              </>
            )
          }
        />
      </div>
    </PageContainer>
  );
}

/** Decision 73: how this client's lines will be sent, said where the lines are; none until a
 * system is connected. */
function useLinesNote(clientId: string): string | undefined {
  const accounting = useAccounting(clientId, false).data;
  const client = useClients().data?.find((c) => c.client_id === clientId);
  if (!accounting?.connected || !client) return undefined;
  const system = accounting.provider_name ?? "the accounting system";
  return client.line_grouping === "BY_ITEM"
    ? `Sent to ${system} item by item: identical items as one line, their quantity added.`
    : `Sent to ${system} as one line per account and VAT.`;
}

/** Decision 89: the system this client's expenses go to as expenses, or undefined while they
 * go as bills (the setting, or a connection not allowed to send them). */
function useExpensesTo(clientId: string): string | undefined {
  const accounting = useAccounting(clientId, false).data;
  const client = useClients().data?.find((c) => c.client_id === clientId);
  if (!accounting?.connected || accounting.expenses_blocked || client?.expenses_sent_as !== "EXPENSE")
    return undefined;
  return accounting.provider_name ?? "the accounting system";
}

/** Decision 111: what is still to choose before Approve, e.g. "Choose Paid through first". */
function choiceFirst(doc: DocumentDetail): string {
  const labels = doc.issues
    .filter((issue) => issue.severity === "CHOICE")
    .map((issue) => FIELD_LABELS[issue.field ?? ""] ?? "the missing values");
  return `Choose ${[...new Set(labels)].join(" and ")} first`;
}

/** An expense sent as an expense is final there once approved (decision 89): said by Approve. */
function finalNote(
  doc: DocumentDetail,
  expensesTo: string | undefined,
  options: CodingOptions | undefined,
): string | undefined {
  if (!expensesTo || doc.invoice?.document_type !== "RECEIPT") return undefined;
  const account = options?.paid_through.find((a) => a.code === doc.invoice?.paid_through);
  return `Final in ${expensesTo} once approved${account ? `: paid through ${account.label}` : ""}.`;
}

/** Who did what, and when (decision 115), in the accounting system's own name. */
function History({ document }: { document: DocumentDetail }) {
  const system =
    useAccounting(document.client_id, false).data?.provider_name ??
    "the accounting system";
  return <DocumentHistory document={document} system={system} />;
}

/**
 * Where an approved document is on its way (decision 70); the posted one links to it there, and
 * comes back to review once the accounting system confirms it was deleted there (decision 76).
 */
function SendingStatus({ document }: { document: DocumentDetail }) {
  const system =
    useAccounting(document.client_id, false).data?.provider_name ??
    "the accounting system";
  const reopen = useReopenDeleted();
  const undo = useUndoApproval();
  if (!document.sending) return null;
  const [tone, text] = sendingText(document.sending, system);
  return (
    <div className="space-y-2">
      <p
        role="status"
        aria-label="Sending"
        className={`flex flex-wrap items-center gap-2 text-sm font-medium ${tone}`}
      >
        <CircleCheck className="size-4" aria-hidden />
        <span>{text}</span>
        {document.external_url && (
          <a
            href={document.external_url}
            target="_blank"
            rel="noreferrer"
            className="inline-flex items-center gap-1 text-foreground underline-offset-4 hover:underline"
          >
            Open in {system}
            <ExternalLink className="size-3.5" aria-hidden />
          </a>
        )}
        {document.sending.state === "held" && (
          <Button
            type="button"
            variant="outline"
            size="xs"
            disabled={undo.isPending}
            onClick={() => undo.mutate({ id: document.document_id, body: null })}
          >
            <Undo2 aria-hidden />
            Undo approval
          </Button>
        )}
        {document.sending.state === "posted" && (
          <Button
            type="button"
            variant="outline"
            size="xs"
            disabled={reopen.isPending}
            onClick={() =>
              reopen.mutate({ id: document.document_id, body: null })
            }
          >
            <Undo2 aria-hidden />
            {reopen.isPending
              ? `Asking ${system}…`
              : `Deleted in ${system}? Send again`}
          </Button>
        )}
      </p>
      {reopen.isError && (
        <ErrorAlert title="Not sent again" error={reopen.error} />
      )}
      {undo.isError && <ErrorAlert title="Not undone" error={undo.error} />}
    </div>
  );
}

function sendingText(sending: Sending, system: string): [string, ReactNode] {
  if (sending.state === "held")
    return [
      "text-warning",
      `Approved, waiting for Send: it goes to ${system} when someone sends it from the review queue (Approved, not sent).`,
    ];
  if (sending.state === "posted") {
    const note = arrivalNote(sending, system);
    return [note.tone, note.long];
  }
  if (sending.state === "paused") {
    return [
      "text-destructive",
      <>
        Paused: {sending.reason}.{" "}
        <Link to="/clients" className="underline underline-offset-2">
          Connect again on the Organization or Business page
        </Link>
        .
      </>,
    ];
  }
  if (sending.state === "retrying") {
    const when = sending.next_try_at
      ? ` at ${formatDateTime(sending.next_try_at)}`
      : "";
    const why = sending.reason ? ` (${sending.reason})` : "";
    return [
      "text-warning",
      `Approved: ${system} will be tried again${when}${why}.`,
    ];
  }
  return ["text-success", `Approved: being sent to ${system}.`];
}

/**
 * A send that gave up (decision 69): the reason, Try again (same key, never twice), and Send back
 * to review while the create request was never sent.
 */
function SendFailed({ document }: { document: DocumentDetail }) {
  const again = useSendAgain();
  const back = useSendBack();
  const sending = document.sending;
  const busy = again.isPending || back.isPending;
  return (
    <Alert variant="destructive" aria-label="Could not send">
      <TriangleAlert aria-hidden />
      <AlertTitle>Could not send to the accounting system</AlertTitle>
      <AlertDescription className="space-y-2">
        <p>{sending?.reason ?? "The reason was not recorded."}</p>
        <div className="flex flex-wrap gap-2">
          <Button
            size="sm"
            disabled={busy}
            onClick={() =>
              again.mutate({ id: document.document_id, body: null })
            }
          >
            <RotateCcw aria-hidden />
            {again.isPending ? "Sending…" : "Try again"}
          </Button>
          {sending?.can_send_back ? (
            <Button
              size="sm"
              variant="outline"
              disabled={busy}
              onClick={() =>
                back.mutate({ id: document.document_id, body: null })
              }
            >
              <Undo2 aria-hidden />
              Send back to review
            </Button>
          ) : (
            <span className="self-center text-xs">
              It may already be in the accounting system, so it cannot be sent
              back: Try again never creates it twice.
            </span>
          )}
        </div>
        {again.isError && (
          <ErrorAlert title="Not tried again" error={again.error} />
        )}
        {back.isError && (
          <ErrorAlert title="Not sent back" error={back.error} />
        )}
      </AlertDescription>
    </Alert>
  );
}

/**
 * Answer key (decision 63): the accountant keeps this document, as last saved, as a correct
 * answer, to measure every change of the reading. Nothing is approved or sent. Saved again
 * after it was marked: the answer is out of date until it is updated.
 */
function AnswerKeyButton({
  documentId,
  updatedAt,
  blockedBy,
}: {
  documentId: string;
  updatedAt: string;
  blockedBy: string | null;
}) {
  const answer = useAnswerKey(documentId);
  const mark = useMarkCorrect(documentId);
  const savedAt = answer.data?.saved_at ?? null;
  const outdated = savedAt !== null && new Date(updatedAt) > new Date(savedAt);
  const error = mark.error && (
    <span className="text-sm text-destructive">{mark.error.message}</span>
  );
  if (savedAt !== null && !outdated) {
    return (
      <span
        role="status"
        className="flex items-center gap-1 text-sm font-medium text-success"
      >
        <BookmarkCheck className="size-4" aria-hidden />
        In answer key
        <Button
          type="button"
          variant="ghost"
          size="xs"
          disabled={mark.isPending}
          onClick={() => mark.mutate(false)}
        >
          Remove
        </Button>
        {error}
      </span>
    );
  }
  return (
    <>
      <Button
        type="button"
        variant="outline"
        disabled={blockedBy !== null || mark.isPending || answer.isLoading}
        title={
          blockedBy ??
          "Keep this document, as saved, as a correct answer for testing. Nothing is approved or sent."
        }
        onClick={() => mark.mutate(true)}
      >
        <BookmarkPlus aria-hidden />
        {outdated ? "Update answer key" : "Correct: add to answer key"}
      </Button>
      {error}
    </>
  );
}

/** What the viewer shows for the field being looked at; nothing for an empty field. */
function highlightFor(
  target: FieldTarget | null,
  places: Highlight["places"] | undefined,
  fetching: boolean,
): Highlight | null {
  if (!target || target.value.trim() === "") return null;
  if (fetching || places === undefined)
    return { label: target.label, state: "searching", places: [] };
  return {
    label: target.label,
    state: places.length ? "found" : "not-found",
    places,
  };
}

function Header({
  document: doc,
  onBack,
  onPrevious,
  onNext,
  position,
}: {
  document: DocumentDetail;
  onBack: () => void;
  onPrevious?: () => void;
  onNext?: () => void;
  position: string | null;
}) {
  return (
    // Sticky: Back, previous / next and the document's status stay in view while scrolling. It
    // sticks into the scroll area's top padding (main: p-4, sm:py-6) and fills it, so nothing
    // scrolls past above it; the negative margin keeps the page where it was at rest.
    <div className="sticky -top-4 z-20 -mt-4 flex flex-wrap items-center gap-3 border-b bg-background pt-4 pb-2 sm:-top-6 sm:-mt-6 sm:pt-6">
      <BackButton onBack={onBack} />
      <h2 className="text-lg font-semibold">{doc.file}</h2>
      <Badge variant="outline">{statusLabel(doc.status)}</Badge>
      {doc.queue && (
        <Badge variant="secondary">{QUEUE_LABELS[doc.queue]}</Badge>
      )}
      {doc.document_type && (
        <span className="text-sm text-muted-foreground">
          {TYPE_LABELS[doc.document_type]}
        </span>
      )}
      <span className="text-sm text-muted-foreground">
        {doc.errors} error{doc.errors === 1 ? "" : "s"} · {doc.warnings} warning
        {doc.warnings === 1 ? "" : "s"}
        {doc.choices > 0 && ` · ${doc.choices} to choose`}
      </span>
      {doc.timings?.extract_ms != null && (
        <span className="text-sm text-muted-foreground">
          {doc.timings.total_ms !== null &&
            `Processed in ${formatDuration(workMs(doc.timings))} · `}
          model {formatDuration(doc.timings.extract_ms)}
        </span>
      )}
      <FolderLine document={doc} />
      {position && (
        <nav
          aria-label="Documents in this list"
          className="ml-auto flex items-center gap-1"
        >
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label="Previous document"
            disabled={!onPrevious}
            onClick={onPrevious}
          >
            <ChevronLeft />
          </Button>
          <span className="text-sm tabular-nums text-muted-foreground">
            {position}
          </span>
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label="Next document"
            disabled={!onNext}
            onClick={onNext}
          >
            <ChevronRight />
          </Button>
        </nav>
      )}
    </div>
  );
}

/** Where the file came from: folder names often carry the date or the supplier, which helps
 * when the document itself shows no date (an app's order screen). On its own row, last. */
function FolderLine({ document: doc }: { document: DocumentDetail }) {
  const folder = doc.source_path.split("/").slice(0, -1).join(" / ");
  return (
    <p
      className="order-last basis-full text-sm text-muted-foreground"
      aria-label="Folder"
    >
      Folder:{" "}
      <span className="font-medium text-foreground">
        {folder || "the top folder"}
      </span>
      {" · "}
      {doc.folder_date
        ? `Folder date ${formatDate(doc.folder_date)}`
        : "No folder date"}
    </p>
  );
}

/** Approve takes the document as last saved and checked: never with unsaved edits or errors.
 * The server checks again before approving. */
function ApproveButton({
  blockedBy,
  pending,
  label,
  onApprove,
  note,
}: {
  blockedBy: string | null;
  pending: boolean;
  label: string;
  onApprove: () => void;
  note?: string; // what approving does, when it is not the usual (decision 89)
}) {
  return (
    <>
      <Button
        type="button"
        className="bg-success text-background hover:bg-success/90"
        disabled={blockedBy !== null || pending}
        onClick={onApprove}
      >
        <CircleCheck aria-hidden />
        {pending ? "Approving…" : label}
      </Button>
      {blockedBy ? (
        <span className="text-sm text-muted-foreground">{blockedBy}</span>
      ) : (
        note && <span className="text-sm text-muted-foreground">{note}</span>
      )}
    </>
  );
}

/** A rejected document (decision 45): bring it back to review, or delete it permanently. The
 * delete asks first: it removes the record and the stored files, and cannot be undone. */
function RejectedActions({
  document,
  onDeleted,
}: {
  document: DocumentDetail;
  onDeleted: () => void;
}) {
  const restore = useRestoreDocument();
  const remove = useDeleteDocument();
  return (
    <div
      role="region"
      aria-label="Rejected document"
      className="space-y-2 rounded-lg border p-3 text-sm"
    >
      <p>
        <span className="font-medium">Rejected.</span> It is not in the review
        queue and will not be sent anywhere.
      </p>
      <div className="flex flex-wrap gap-2">
        <Button
          size="sm"
          variant="outline"
          disabled={restore.isPending || remove.isPending}
          onClick={() =>
            restore.mutate({ id: document.document_id, body: null })
          }
        >
          <RotateCcw aria-hidden />
          Bring back to review
        </Button>
        <Button
          size="sm"
          variant="destructive"
          disabled={restore.isPending || remove.isPending}
          onClick={() => {
            const sure = window.confirm(
              `Delete "${document.file}" permanently?\n\nIts data, history and stored copy are removed. This cannot be undone.`,
            );
            if (sure)
              remove.mutate(document.document_id, { onSuccess: onDeleted });
          }}
        >
          <Trash2 aria-hidden />
          Delete permanently
        </Button>
      </div>
      {restore.isError && (
        <ErrorAlert title="Not brought back" error={restore.error} />
      )}
      {remove.isError && (
        <ErrorAlert title="Not deleted" error={remove.error} />
      )}
    </div>
  );
}

function BackButton({ onBack }: { onBack: () => void }) {
  return (
    <Button variant="outline" size="sm" onClick={onBack}>
      <ArrowLeft aria-hidden />
      Back
    </Button>
  );
}

const LEAVE_WARNING = "You have unsaved changes. Leave without saving?";

/** Ask before leaving the page (in the app or closing the tab) with unsaved edits. */
function useUnsavedChangesGuard(dirty: boolean) {
  const blocker = useBlocker(dirty);
  useEffect(() => {
    if (blocker.state !== "blocked") return;
    if (window.confirm(LEAVE_WARNING)) blocker.proceed();
    else blocker.reset();
  }, [blocker]);
  useEffect(() => {
    if (!dirty) return;
    const warn = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [dirty]);
}
