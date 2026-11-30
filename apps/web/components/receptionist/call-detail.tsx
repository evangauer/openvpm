"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import {
  ArrowLeft,
  CalendarDays,
  Check,
  Clipboard,
  History,
  Link2,
  MessageSquare,
  Phone,
  Play,
  RotateCcw,
  TriangleAlert,
  UserRound,
} from "lucide-react";
import { toast } from "sonner";
import { trpc } from "@/lib/trpc";
import { cn } from "@/lib/utils";
import { useUnsavedChangesGuard } from "@/lib/use-unsaved-changes-guard";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { FormField } from "@/components/ui/form-field";
import { Textarea } from "@/components/ui/textarea";
import { EmptyState } from "@/components/common/empty-state";
import {
  ReceptionistError,
  ReceptionistLoading,
  ReceptionistRefreshWarning,
} from "./feedback";
import {
  attentionCopy,
  callDateLabel,
  callIdentity,
  callStatusLabel,
  currentTranscript,
  durationLabel,
  followupLabel,
  receptionistCallPath,
  transcriptText,
} from "./presentation";

const UNSAVED_NOTE =
  "Your internal note has not been saved. Leave and discard it?";

export function ReceptionistCallDetail({
  id,
  onBack,
  onDirtyChanged,
}: {
  id: string;
  onBack: () => void;
  onDirtyChanged?: (dirty: boolean) => void;
}) {
  const utils = trpc.useUtils();
  const [note, setNote] = useState("");
  const heading = useRef<HTMLHeadingElement>(null);
  const noteInput = useRef<HTMLTextAreaElement>(null);
  const dirty = note.trim().length > 0;
  useUnsavedChangesGuard(dirty, UNSAVED_NOTE);
  useEffect(() => {
    onDirtyChanged?.(dirty);
  }, [dirty, onDirtyChanged]);
  useEffect(
    () => () => {
      onDirtyChanged?.(false);
    },
    [onDirtyChanged],
  );
  const detail = trpc.receptionist.getCall.useQuery(
    { id },
    { retry: false, refetchInterval: 15000 },
  );
  const staff = trpc.receptionist.assignableStaff.useQuery(undefined, {
    retry: false,
  });
  const loaded = Boolean(detail.data);
  useEffect(() => {
    if (loaded) heading.current?.focus();
  }, [loaded]);
  async function refresh() {
    await Promise.all([
      utils.receptionist.getCall.invalidate({ id }),
      utils.receptionist.listCalls.invalidate(),
      utils.receptionist.summary.invalidate(),
    ]);
  }
  const assign = trpc.receptionist.assignCall.useMutation({
    onSuccess: async () => {
      await refresh();
      toast.success("Follow-up owner updated");
    },
    onError: (error) => toast.error(error.message),
  });
  const followup = trpc.receptionist.updateFollowup.useMutation({
    onSuccess: async () => {
      await refresh();
      toast.success("Follow-up updated");
    },
    onError: (error) => toast.error(error.message),
  });
  const addNote = trpc.receptionist.addNote.useMutation({
    onSuccess: async () => {
      setNote("");
      await refresh();
      toast.success("Internal note saved");
      noteInput.current?.focus();
    },
    onError: (error) => toast.error(error.message),
  });
  async function copy(value: string, label: string) {
    try {
      await navigator.clipboard.writeText(value);
      toast.success(`${label} copied`);
    } catch {
      toast.error(
        `Couldn't copy ${label.toLowerCase()}. Select the text and copy it manually.`,
      );
    }
  }
  // The shared guard handles dirty anchor navigation and its history sentinel.
  // Keep clean navigation in Next.js without racing a guard cleanup/router push.
  const backButton = (
    <Button asChild variant="ghost" className="self-start">
      <a
        href={receptionistCallPath(null)}
        onClick={(event) => {
          if (!dirty) {
            event.preventDefault();
            onBack();
          }
        }}
      >
        <ArrowLeft className="mr-2 size-4" aria-hidden="true" />
        Back to calls
      </a>
    </Button>
  );
  if (detail.isLoading)
    return (
      <div className="flex flex-col gap-4 py-4">
        {backButton}
        <ReceptionistLoading>Loading call…</ReceptionistLoading>
      </div>
    );
  if (!detail.data)
    return (
      <div className="flex flex-col gap-4 py-4">
        {backButton}
        {detail.error?.data?.code === "NOT_FOUND" ? (
          <EmptyState
            icon={Phone}
            title="Call not found"
            description="This call may no longer be available or may belong to another practice. Return to your inbox to choose a call."
          />
        ) : (
          <ReceptionistError onRetry={() => void detail.refetch()} />
        )}
      </div>
    );
  const { call, events, notes, history } = detail.data;
  const identity = callIdentity(events, call.callerNumber);
  const requests = events.filter(
    (row) =>
      row.event.type === "message" || row.event.type === "appointment_request",
  );
  const transcript = currentTranscript(events);
  const transfers = events.filter((row) => row.event.type === "transfer");
  const reconciliations = events.filter(
    (row) => row.event.type === "reconciliation",
  );
  const latestReconciliation = reconciliations.at(-1);
  const reconciled =
    call.status === "ended" &&
    latestReconciliation?.event.type === "reconciliation";
  const attention = attentionCopy(call, events);
  const saving = assign.isPending || followup.isPending;
  const inactiveAssignee =
    call.assigneeId &&
    !staff.data?.some((person) => person.id === call.assigneeId);
  return (
    <div className="flex flex-col gap-5 py-4">
      {detail.error ? (
        <ReceptionistRefreshWarning
          resource="call details"
          isRetrying={detail.isFetching}
          onRetry={() => void detail.refetch()}
        />
      ) : null}
      <div className="flex flex-wrap items-center justify-between gap-2">
        {backButton}
        <Button
          variant="outline"
          size="sm"
          onClick={() =>
            void copy(
              new URL(receptionistCallPath(id), window.location.origin).href,
              "Call link",
            )
          }
        >
          <Link2 className="mr-2 size-4" aria-hidden="true" />
          Copy call link
        </Button>
      </div>
      <Card>
        <CardHeader className="gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <Badge variant={call.mode === "test" ? "secondary" : "outline"}>
              {call.mode === "test" ? "Test call" : "Practice call"}
            </Badge>
            <Badge variant="outline">
              {reconciled &&
              latestReconciliation.event.type === "reconciliation"
                ? latestReconciliation.event.outcome === "transferred"
                  ? "Staff transfer manually verified"
                  : "Call termination manually verified"
                : callStatusLabel(call.terminalReason || call.status)}
            </Badge>
            {call.needsAttention ? (
              <Badge variant="warning">Needs attention</Badge>
            ) : null}
          </div>
          <h2
            ref={heading}
            tabIndex={-1}
            className="break-words font-heading text-2xl font-semibold tracking-tight outline-none"
          >
            {identity.name}
          </h2>
          <CardDescription>
            {identity.petName ? `${identity.petName} · ` : ""}
            {call.locationName} · {callDateLabel(call.startedAt)}
          </CardDescription>
        </CardHeader>
        <CardContent className="flex flex-col gap-4">
          {call.mode === "test" ? (
            <p className="rounded-md bg-muted p-3 text-sm text-muted-foreground">
              This was a receptionist test call. Keep test follow-ups separate
              from client care.
            </p>
          ) : null}
          <dl className="grid gap-3 text-sm sm:grid-cols-3">
            <div>
              <dt className="text-xs text-muted-foreground">Caller ID</dt>
              <dd className="mt-1 break-words font-medium">
                {call.callerNumber || "Not provided"}
              </dd>
            </div>
            <div>
              <dt className="text-xs text-muted-foreground">Practice line</dt>
              <dd className="mt-1 break-words font-medium">
                {call.calledNumber}
              </dd>
            </div>
            <div>
              <dt className="text-xs text-muted-foreground">
                {call.usageVerified
                  ? "Observed duration"
                  : "Estimated duration"}
              </dt>
              <dd className="mt-1 font-medium">
                {durationLabel(call.durationSeconds)}
              </dd>
            </div>
          </dl>
          {identity.callbackNumber ? (
            <div className="flex flex-wrap gap-2">
              <Button asChild size="sm">
                <a href={`tel:${identity.callbackNumber}`}>
                  <Phone className="mr-2 size-4" aria-hidden="true" />
                  Call caller
                </a>
              </Button>
              <Button
                variant="outline"
                size="sm"
                onClick={() =>
                  void copy(identity.callbackNumber!, "Phone number")
                }
              >
                <Clipboard className="mr-2 size-4" aria-hidden="true" />
                Copy phone number
              </Button>
            </div>
          ) : (
            <p className="text-sm text-muted-foreground">
              No callback number or caller ID was received.
            </p>
          )}
        </CardContent>
      </Card>
      {attention ? (
        <div
          role="status"
          className="flex items-start gap-3 rounded-lg border border-amber-200 bg-amber-50 p-4 text-amber-950 dark:border-amber-900 dark:bg-amber-950/40 dark:text-amber-100"
        >
          <TriangleAlert
            className="mt-0.5 size-5 shrink-0"
            aria-hidden="true"
          />
          <div>
            <h3 className="font-semibold">{attention.title}</h3>
            <p className="mt-1 text-sm">{attention.description}</p>
          </div>
        </div>
      ) : null}
      <div className="grid items-start gap-5 xl:grid-cols-[minmax(0,1fr)_minmax(18rem,0.65fr)]">
        <div className="flex min-w-0 flex-col gap-5">
          <section
            className="flex flex-col gap-3"
            aria-labelledby="saved-requests-heading"
          >
            <h3
              id="saved-requests-heading"
              className="font-heading text-lg font-semibold"
            >
              Messages &amp; appointment requests
            </h3>
            {requests.length ? (
              requests.map(({ id: eventId, createdAt, event }) => {
                if (
                  event.type !== "message" &&
                  event.type !== "appointment_request"
                )
                  return null;
                return (
                  <Card key={eventId}>
                    <CardHeader>
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <CardTitle className="text-base">
                          {event.type === "appointment_request"
                            ? "Appointment requested"
                            : "Message for the team"}
                        </CardTitle>
                        {event.type === "appointment_request" ? (
                          <Badge variant="info">Not booked</Badge>
                        ) : null}
                      </div>
                      <CardDescription>
                        {event.callerName}
                        {event.petName ? ` · ${event.petName}` : ""} ·{" "}
                        {callDateLabel(createdAt)}
                      </CardDescription>
                    </CardHeader>
                    <CardContent className="flex flex-col gap-4">
                      <p className="whitespace-pre-wrap break-words text-sm leading-relaxed">
                        {event.body}
                      </p>
                      <p className="text-xs text-muted-foreground">
                        {event.callbackNumber ? (
                          <>
                            Requested callback:{" "}
                            <a
                              className="font-medium text-foreground underline underline-offset-4"
                              href={`tel:${event.callbackNumber}`}
                            >
                              {event.callbackNumber}
                            </a>
                          </>
                        ) : (
                          "No callback number was provided in this request."
                        )}
                      </p>
                      {event.type === "appointment_request" ? (
                        <div className="flex flex-col items-start gap-3 rounded-md bg-muted p-3">
                          <p className="text-sm text-muted-foreground">
                            Check availability and contact the caller to
                            confirm. This request does not create an
                            appointment.
                          </p>
                          <Button asChild variant="outline" size="sm">
                            <Link href="/schedule">
                              <CalendarDays
                                className="mr-2 size-4"
                                aria-hidden="true"
                              />
                              Open schedule
                            </Link>
                          </Button>
                        </div>
                      ) : null}
                    </CardContent>
                  </Card>
                );
              })
            ) : (
              <EmptyState
                icon={MessageSquare}
                title="No saved message"
                description="Review the transcript for anything the caller needs. A call can end before the receptionist has saved a complete message."
              />
            )}
          </section>
          {transfers.length ? (
            <Card>
              <CardHeader>
                <CardTitle className="text-base">Staff transfer</CardTitle>
              </CardHeader>
              <CardContent>
                <ol className="flex flex-col gap-3">
                  {transfers.map(
                    ({ id: eventId, createdAt, sequence, event }) =>
                      event.type === "transfer" ? (
                        <li key={eventId}>
                          <p className="text-sm">
                            {event.state === "connected"
                              ? "Staff answered the transfer."
                              : event.state === "failed"
                                ? reconciled &&
                                  latestReconciliation.sequence > sequence
                                  ? "The provider reported an unsuccessful transfer at the time. See the operator reconciliation below."
                                  : "The transfer did not connect. The receptionist could continue taking a message."
                                : event.state === "unknown"
                                  ? reconciled &&
                                    latestReconciliation.sequence > sequence
                                    ? "The automatic transfer result could not be confirmed at the time. See the operator reconciliation below."
                                    : "The transfer result could not be confirmed. Check with your team before calling back."
                                  : "A transfer to staff was requested."}
                          </p>
                          <p className="mt-1 text-xs text-muted-foreground">
                            {callDateLabel(createdAt)}
                          </p>
                        </li>
                      ) : null,
                  )}
                </ol>
              </CardContent>
            </Card>
          ) : null}
          {reconciliations.length ? (
            <Card>
              <CardHeader>
                <CardTitle className="text-base">
                  Operator reconciliation
                </CardTitle>
                <CardDescription>
                  A recovery outcome recorded by an operator after manual
                  verification. This is separate from automatic provider events.
                </CardDescription>
              </CardHeader>
              <CardContent>
                <ol
                  className="flex flex-col gap-4"
                  aria-label="Operator recovery evidence"
                >
                  {reconciliations.map(({ id: eventId, createdAt, event }) =>
                    event.type === "reconciliation" ? (
                      <li key={eventId} className="flex flex-col gap-2">
                        <p className="text-sm font-medium">
                          {event.outcome === "transferred"
                            ? "Staff transfer manually verified"
                            : "Call termination manually verified"}
                        </p>
                        <dl className="text-sm">
                          <dt className="text-xs text-muted-foreground">
                            Evidence reference
                          </dt>
                          <dd className="mt-1 whitespace-pre-wrap break-words">
                            {event.evidenceReference}
                          </dd>
                        </dl>
                        <p className="text-xs text-muted-foreground">
                          Recorded {callDateLabel(createdAt)}
                        </p>
                      </li>
                    ) : null,
                  )}
                </ol>
                <p className="mt-4 text-xs text-muted-foreground">
                  Use this reference when checking the recovery with your
                  hosting operator. Review any remaining caller follow-up with
                  your team.
                </p>
              </CardContent>
            </Card>
          ) : null}
          <details className="group rounded-lg border border-border bg-card">
            <summary className="cursor-pointer rounded-lg p-4 font-semibold focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
              Call transcript{" "}
              <span className="ml-2 text-sm font-normal text-muted-foreground">
                {transcript.length} {transcript.length === 1 ? "turn" : "turns"}
              </span>
            </summary>
            <div className="flex flex-col gap-4 border-t border-border p-4">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <p className="max-w-lg text-sm text-muted-foreground">
                  Automatically transcribed; names and details may be
                  inaccurate. Confirm important information with the caller.
                </p>
                <Button
                  variant="outline"
                  size="sm"
                  disabled={!transcript.length}
                  onClick={() =>
                    void copy(transcriptText(events), "Transcript")
                  }
                >
                  <Clipboard className="mr-2 size-4" aria-hidden="true" />
                  Copy transcript
                </Button>
              </div>
              {transcript.length ? (
                <ol className="flex flex-col gap-3">
                  {transcript.map(({ id: eventId, event }) =>
                    event.type === "transcript" ? (
                      <li
                        key={eventId}
                        className={cn(
                          "rounded-lg border border-border p-4",
                          event.role === "assistant" ? "bg-muted" : "bg-card",
                        )}
                      >
                        <p className="mb-1 text-xs font-semibold text-muted-foreground">
                          {event.role === "caller"
                            ? "Caller"
                            : "AI receptionist"}
                        </p>
                        <p className="whitespace-pre-wrap break-words text-sm leading-relaxed">
                          {event.text}
                        </p>
                      </li>
                    ) : null,
                  )}
                </ol>
              ) : (
                <p className="text-sm text-muted-foreground">
                  No transcript has been received for this call.
                </p>
              )}
            </div>
          </details>
        </div>
        <aside
          className="flex min-w-0 flex-col gap-5"
          aria-label="Call follow-up"
        >
          <Card>
            <CardHeader>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <CardTitle className="text-base">Team follow-up</CardTitle>
                <Badge
                  variant={
                    call.followupStatus === "done" ? "success" : "outline"
                  }
                >
                  {followupLabel(call.followupStatus)}
                </Badge>
              </div>
              <CardDescription>
                Assign the next step so your team knows who is handling it.
              </CardDescription>
            </CardHeader>
            <CardContent className="flex flex-col gap-4">
              <FormField label="Follow-up owner" htmlFor="receptionist-owner">
                <select
                  id="receptionist-owner"
                  className="h-10 w-full rounded-md border border-input bg-background px-3 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  value={call.assigneeId || "unassigned"}
                  disabled={saving || staff.isLoading || Boolean(staff.error)}
                  onChange={(event) =>
                    assign.mutate({
                      id,
                      assigneeId:
                        event.target.value === "unassigned"
                          ? null
                          : event.target.value,
                    })
                  }
                >
                  <option value="unassigned">Unassigned</option>
                  {inactiveAssignee ? (
                    <option value={call.assigneeId!} disabled>
                      {call.assigneeName || "Former team member"} (unavailable)
                    </option>
                  ) : null}
                  {staff.data?.map((person) => (
                    <option key={person.id} value={person.id}>
                      {person.name}
                    </option>
                  ))}
                </select>
              </FormField>
              {staff.error ? (
                <div role="alert" className="text-sm text-destructive">
                  Couldn&apos;t load the team.{" "}
                  <button
                    type="button"
                    className="underline underline-offset-4"
                    onClick={() => void staff.refetch()}
                  >
                    Try again
                  </button>
                </div>
              ) : null}
              <div className="flex flex-wrap gap-2">
                {call.followupStatus === "done" ? (
                  <Button
                    variant="outline"
                    disabled={saving}
                    onClick={() => followup.mutate({ id, status: "open" })}
                  >
                    <RotateCcw className="mr-2 size-4" aria-hidden="true" />
                    Reopen follow-up
                  </Button>
                ) : (
                  <>
                    {call.followupStatus === "open" ? (
                      <Button
                        variant="outline"
                        disabled={saving}
                        onClick={() =>
                          followup.mutate({ id, status: "in_progress" })
                        }
                      >
                        <Play className="mr-2 size-4" aria-hidden="true" />
                        Start follow-up
                      </Button>
                    ) : null}
                    <Button
                      disabled={saving || call.status !== "ended"}
                      onClick={() => followup.mutate({ id, status: "done" })}
                    >
                      <Check className="mr-2 size-4" aria-hidden="true" />
                      Mark done
                    </Button>
                  </>
                )}
              </div>
              {call.status !== "ended" ? (
                <p className="text-xs text-muted-foreground">
                  You can assign and add notes now. Mark done becomes available
                  when the call has ended.
                </p>
              ) : (
                <p className="text-xs text-muted-foreground">
                  Mark done after your team has addressed the caller&apos;s
                  request. This does not book an appointment.
                </p>
              )}
            </CardContent>
          </Card>
          <Card>
            <CardHeader>
              <CardTitle className="text-base">Internal notes</CardTitle>
              <CardDescription>
                For your practice team. Notes are not sent to the caller or used
                by the AI.
              </CardDescription>
            </CardHeader>
            <CardContent className="flex flex-col gap-5">
              <form
                className="flex flex-col gap-3"
                onSubmit={(event) => {
                  event.preventDefault();
                  if (dirty && !addNote.isPending)
                    addNote.mutate({ id, body: note.trim() });
                }}
              >
                <FormField label="Internal note" htmlFor="receptionist-note">
                  <Textarea
                    ref={noteInput}
                    id="receptionist-note"
                    value={note}
                    onChange={(event) => setNote(event.target.value)}
                    maxLength={4000}
                    aria-describedby="receptionist-note-length"
                    rows={4}
                    disabled={addNote.isPending}
                    placeholder="What did you do, and what needs to happen next?"
                  />
                </FormField>
                <p
                  id="receptionist-note-length"
                  className="text-xs tabular-nums text-muted-foreground"
                >
                  {note.length.toLocaleString()} / 4,000 characters
                </p>
                <div className="flex items-center justify-between gap-3">
                  <p className="text-xs text-muted-foreground">
                    {dirty ? "Unsaved note" : "Notes are saved to this call"}
                  </p>
                  <Button
                    type="submit"
                    size="sm"
                    disabled={!dirty || addNote.isPending}
                  >
                    {addNote.isPending ? "Saving note…" : "Add note"}
                  </Button>
                </div>
              </form>
              {notes.length ? (
                <ol
                  className="flex flex-col gap-4 border-t border-border pt-4"
                  aria-label="Saved internal notes"
                >
                  {notes.map((entry) => (
                    <li key={entry.id} className="flex flex-col gap-2">
                      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs">
                        <span className="inline-flex items-center gap-1 font-medium">
                          <UserRound className="size-3" aria-hidden="true" />
                          {entry.authorName || "Former team member"}
                        </span>
                        <span className="text-muted-foreground">
                          {callDateLabel(entry.createdAt)}
                        </span>
                      </div>
                      <p className="whitespace-pre-wrap break-words text-sm leading-relaxed">
                        {entry.body}
                      </p>
                    </li>
                  ))}
                </ol>
              ) : (
                <p className="text-sm text-muted-foreground">
                  No internal notes yet.
                </p>
              )}
            </CardContent>
          </Card>
          <details className="rounded-lg border border-border bg-card">
            <summary className="cursor-pointer rounded-lg p-4 font-semibold focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
              <History className="mr-2 inline size-4" aria-hidden="true" />
              Follow-up history
            </summary>
            <div className="border-t border-border p-4">
              {history.length ? (
                <ol className="flex flex-col gap-4">
                  {history.map((entry) => (
                    <li key={entry.id}>
                      <p className="text-sm">{entry.detail}</p>
                      <p className="mt-1 text-xs text-muted-foreground">
                        {entry.actorName || "Former team member"} ·{" "}
                        {callDateLabel(entry.createdAt)}
                      </p>
                    </li>
                  ))}
                </ol>
              ) : (
                <p className="text-sm text-muted-foreground">
                  No follow-up changes yet.
                </p>
              )}
            </div>
          </details>
        </aside>
      </div>
    </div>
  );
}
