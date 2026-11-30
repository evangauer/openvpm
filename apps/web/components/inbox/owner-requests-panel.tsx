"use client";
import {
  confirmDiscardGuardedChanges,
  useUnsavedChangesGuard,
} from "@/lib/use-unsaved-changes-guard";
import { useState } from "react";
import { trpc } from "@/lib/trpc";
import { dateTimeLocalInputUtcInstant } from "@/lib/date-input";
import { formatPortalDateTime } from "@/lib/portal/date";
import { Button } from "@/components/ui/button";
import type { inferRouterOutputs } from "@trpc/server";
import type { AppRouter } from "@/server/routers/_app";
type RouterOutputs = inferRouterOutputs<AppRouter>;

type Row = RouterOutputs["ownerRequests"]["list"][number];
function RequestCard({
  row,
  role,
  timezone,
  onSaved,
}: {
  row: Row;
  role?: string | null;
  timezone?: string | null;
  onSaved: () => Promise<void>;
}) {
  const r = row.request;
  timezone = row.practiceTimezone;
  const [saving, setSaving] = useState(false);
  const [note, setNote] = useState("");
  const [time, setTime] = useState(
    r.preferredDate && r.preferredTime
      ? `${r.preferredDate}T${r.preferredTime}`
      : "",
  );
  const [error, setError] = useState<string | null>(null);
  const decline = trpc.ownerRequests.decline.useMutation();
  const cancel = trpc.appointments.updateStatus.useMutation();
  const move = trpc.appointments.reschedule.useMutation();
  const refill = trpc.records.recordPrescriptionRefill.useMutation();
  const clinician = role === "admin" || role === "veterinarian";
  const canReview = clinician || (role === "front_desk" && r.kind !== "refill");
  const busy =
    saving ||
    decline.isPending ||
    cancel.isPending ||
    move.isPending ||
    refill.isPending;
  const initialTime =
    r.preferredDate && r.preferredTime
      ? `${r.preferredDate}T${r.preferredTime}`
      : "";
  useUnsavedChangesGuard(
    r.state === "pending" &&
      (busy || Boolean(note.trim()) || time !== initialTime),
  );
  async function decide(accepted: boolean) {
    if (busy) return;
    setSaving(true);
    setError(null);
    try {
      if (!accepted) {
        if (note.trim().length < 5)
          throw new Error("Explain the decision in at least 5 characters.");
        await decline.mutateAsync({ id: r.id, note });
      } else if (r.kind === "cancel") {
        if (
          !window.confirm(
            `Approve cancellation for ${row.patientName} (${row.clientFirstName} ${row.clientLastName})?`,
          )
        )
          return;
        await cancel.mutateAsync({
          id: r.appointmentId!,
          status: "cancelled",
          ownerRequestId: r.id,
          ownerDecisionNote: note.trim() || undefined,
        });
      } else if (r.kind === "reschedule") {
        if (!timezone)
          throw new Error("Configure the clinic timezone before rescheduling.");
        const start = dateTimeLocalInputUtcInstant(time, timezone);
        if (!start || !row.startTime || !row.endTime)
          throw new Error("Choose a valid clinic date and time.");
        const duration =
          new Date(row.endTime).getTime() - new Date(row.startTime).getTime();
        if (
          !window.confirm(
            `Approve moving ${row.patientName}'s appointment to ${formatPortalDateTime(start, undefined, timezone)}? Existing provider and capacity checks will apply.`,
          )
        )
          return;
        await move.mutateAsync({
          id: r.appointmentId!,
          ownerRequestId: r.id,
          ownerDecisionNote: note.trim() || undefined,
          startTime: start.toISOString(),
          endTime: new Date(start.getTime() + duration).toISOString(),
        });
      } else {
        if (note.trim().length < 5)
          throw new Error(
            "Record your clinician review in at least 5 characters.",
          );
        if (
          !window.confirm(
            `Record one refill for ${row.patientName}: ${row.medicationName}? This applies the existing prescription and inventory rules.`,
          )
        )
          return;
        await refill.mutateAsync({
          id: r.prescriptionId!,
          operationId: r.id,
          ownerRequestId: r.id,
          note,
        });
      }
      await onSaved();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Unable to save decision.");
      await onSaved();
    } finally {
      setSaving(false);
    }
  }
  return (
    <article
      aria-label={`${row.patientName} ${r.kind} request`}
      className="space-y-2 rounded-xl border bg-card p-4 text-sm"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="font-semibold">
          {row.patientName} · {row.clientFirstName} {row.clientLastName}
        </h3>
        <span className="rounded bg-muted px-2 py-1 capitalize">{r.state}</span>
      </div>
      <p>
        {r.kind === "refill"
          ? `Refill: ${row.medicationName || "prescription"}`
          : r.kind === "cancel"
            ? "Appointment cancellation"
            : "Appointment time change"}
      </p>
      <p className="text-muted-foreground">
        Owner submitted{" "}
        {formatPortalDateTime(r.submittedAt, undefined, timezone)}
      </p>
      {r.snapshot.startTime && (
        <p>
          Original visit:{" "}
          {formatPortalDateTime(r.snapshot.startTime, undefined, timezone)} ·{" "}
          {r.snapshot.status}
        </p>
      )}
      {row.startTime && (
        <p>
          Current visit:{" "}
          {formatPortalDateTime(row.startTime, undefined, timezone)} ·{" "}
          {row.appointmentStatus}
        </p>
      )}
      {r.preferredDate && (
        <p>
          Owner preference: {r.preferredDate} at {r.preferredTime} (
          {timezone || "clinic local time"})
        </p>
      )}
      {r.kind === "refill" && (
        <p>
          Current refills remaining: {row.refillsRemaining ?? "Unavailable"}
        </p>
      )}
      <p className="whitespace-pre-wrap">Owner reason: {r.reason}</p>
      {r.decisionNote && (
        <p className="whitespace-pre-wrap">
          {r.decisionNote} — {row.reviewerName || "Clinic staff"}
          {r.decidedAt
            ? `, ${formatPortalDateTime(r.decidedAt, undefined, timezone)}`
            : ""}
        </p>
      )}
      {r.state === "pending" && canReview && (
        <fieldset disabled={busy} className="min-w-0 space-y-2">
          {r.kind === "reschedule" && !timezone && (
            <p role="alert">
              Configure the clinic timezone before approving a time change.
            </p>
          )}
          {r.kind === "reschedule" && (
            <label className="block">
              Clinic-reviewed time ({timezone || "clinic local time"})
              <input
                className="mt-1 block min-h-11 max-w-full rounded border bg-background p-2"
                type="datetime-local"
                value={time}
                onChange={(e) => setTime(e.target.value)}
              />
              <span className="text-muted-foreground">
                Keeps the current provider, location and duration. Changed
                confirmed visits require confirmation again.
              </span>
            </label>
          )}
          <label className="block">
            Decision note (visible to owner)
            <textarea
              className="mt-1 block min-h-20 w-full rounded border bg-background p-2"
              maxLength={r.kind === "refill" ? 500 : 2000}
              value={note}
              onChange={(e) => setNote(e.target.value)}
            />
          </label>
          {error && (
            <p role="alert" className="text-destructive">
              {error}
            </p>
          )}
          <div className="flex flex-wrap gap-2">
            <Button
              className="min-h-11"
              disabled={busy || (r.kind === "reschedule" && !timezone)}
              onClick={() => void decide(true)}
            >
              {r.kind === "refill"
                ? "Record reviewed refill"
                : r.kind === "cancel"
                  ? "Approve cancellation"
                  : "Approve time change"}
            </Button>
            <Button
              className="min-h-11"
              variant="outline"
              disabled={busy}
              onClick={() => void decide(false)}
            >
              Decline with explanation
            </Button>
          </div>
        </fieldset>
      )}
      {r.state === "pending" && !canReview && (
        <p className="text-muted-foreground">
          {r.kind === "refill"
            ? "Requires veterinarian or administrator review."
            : "Requires scheduling staff review."}
        </p>
      )}
    </article>
  );
}
export function OwnerRequestsPanel({
  role,
  timezone,
}: {
  role?: string | null;
  timezone?: string | null;
}) {
  const [state, setState] = useState<"pending" | "accepted" | "declined">(
    "pending",
  );
  const [offset, setOffset] = useState(0);
  const query = trpc.ownerRequests.list.useQuery({ state, offset });
  const utils = trpc.useUtils();
  async function refresh() {
    await Promise.all([
      utils.ownerRequests.list.invalidate(),
      utils.appointments.invalidate(),
      utils.records.invalidate(),
    ]);
  }
  return (
    <section className="min-h-0 flex-1 overflow-y-auto space-y-3 pb-4">
      <label className="block text-sm">
        Request status
        <select
          className="ml-2 min-h-11 rounded border bg-background px-3"
          value={state}
          onChange={(e) => {
            if (confirmDiscardGuardedChanges()) {
              setState(e.target.value as typeof state);
              setOffset(0);
            }
          }}
        >
          <option value="pending">Awaiting review</option>
          <option value="accepted">Accepted</option>
          <option value="declined">Declined</option>
        </select>
      </label>
      <p className="text-sm text-muted-foreground">
        Decisions appear in the authenticated owner portal. No email or text is
        sent by these actions.
      </p>
      {query.isLoading && <p>Loading requests…</p>}
      {query.error && (
        <div role="alert">
          <p>{query.error.message}</p>
          <Button className="min-h-11" onClick={() => void query.refetch()}>
            Retry
          </Button>
        </div>
      )}
      {query.data?.length === 0 && (
        <p className="py-8 text-muted-foreground">No {state} requests.</p>
      )}
      {query.data?.slice(0, 50).map((row) => (
        <RequestCard
          key={row.request.id}
          row={row}
          role={role}
          timezone={timezone}
          onSaved={refresh}
        />
      ))}
      <div className="flex gap-2">
        <Button
          className="min-h-11"
          variant="outline"
          disabled={offset === 0 || query.isFetching}
          onClick={() => {
            if (confirmDiscardGuardedChanges())
              setOffset(Math.max(0, offset - 50));
          }}
        >
          Previous requests
        </Button>
        <Button
          className="min-h-11"
          variant="outline"
          disabled={(query.data?.length ?? 0) <= 50 || query.isFetching}
          onClick={() => {
            if (confirmDiscardGuardedChanges()) setOffset(offset + 50);
          }}
        >
          More requests
        </Button>
      </div>
    </section>
  );
}
