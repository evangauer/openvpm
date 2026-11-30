"use client";
import { browserUuid } from "@/lib/browser-uuid";
import { useState } from "react";
import { trpc } from "@/lib/trpc";
import { useUnsavedChangesGuard } from "@/lib/use-unsaved-changes-guard";
import { formatPortalDateTime } from "@/lib/portal/date";

export function OwnerRequestAction({
  patientId,
  targetId,
  patientName,
  kind,
  disabledReason,
  timezone,
}: {
  patientId: string;
  targetId: string;
  patientName: string;
  kind: "appointment" | "refill";
  disabledReason?: string | null;
  timezone?: string | null;
}) {
  const [open, setOpen] = useState(false);
  const [requestKind, setRequestKind] = useState<
    "cancel" | "reschedule" | "refill"
  >(kind === "refill" ? "refill" : "reschedule");
  const [reason, setReason] = useState("");
  const [date, setDate] = useState("");
  const [time, setTime] = useState("");
  const [operationId, setOperationId] = useState<string | null>(null);
  const [success, setSuccess] = useState(false);
  const utils = trpc.useUtils();
  const history = trpc.portal.getOwnerRequests.useQuery({
    targetId,
    state: "pending",
  });
  const pending = history.data?.some(
    (row) =>
      row.request.state === "pending" &&
      (row.request.appointmentId ?? row.request.prescriptionId) === targetId,
  );
  const mutation = trpc.portal.submitOwnerRequest.useMutation({
    onSuccess: async () => {
      setOpen(false);
      setReason("");
      setDate("");
      setTime("");
      setSuccess(true);
      setOperationId(null);
      await utils.portal.getOwnerRequests.invalidate();
    },
  });
  useUnsavedChangesGuard(
    mutation.isPending || (open && Boolean(reason || date || time)),
  );
  const change = () => {
    if (mutation.isPending) return;
    setOperationId(null);
    mutation.reset();
    setSuccess(false);
  };
  return (
    <div className="mt-3 text-sm">
      {success && (
        <p role="status" className="text-green-700">
          Request saved for {patientName}. The clinic will review it; check the
          request history for its decision.
        </p>
      )}
      {pending ? (
        <p className="text-amber-800">
          A request is awaiting clinic review. The appointment or prescription
          remains unchanged.
        </p>
      ) : !open ? (
        <>
          <button
            type="button"
            className="min-h-11 rounded-lg border px-3 font-medium text-primary disabled:opacity-60"
            disabled={Boolean(disabledReason) || !history.data}
            onClick={() => {
              setOpen(true);
              setSuccess(false);
            }}
          >
            {kind === "refill"
              ? "Request refill"
              : "Request change or cancellation"}
          </button>
          {disabledReason && (
            <p className="mt-1 text-gray-600">{disabledReason}</p>
          )}
          {history.error && (
            <button
              type="button"
              className="min-h-11 underline"
              onClick={() => void history.refetch()}
            >
              Retry request status
            </button>
          )}
        </>
      ) : (
        <form
          aria-label={`Request for ${patientName}`}
          className="space-y-3 rounded-lg border p-3"
          onSubmit={(event) => {
            event.preventDefault();
            if (mutation.isPending) return;
            const id = operationId ?? browserUuid();
            setOperationId(id);
            mutation.mutate({
              operationId: id,
              patientId,
              targetId,
              kind: requestKind,
              reason,
              ...(requestKind === "reschedule"
                ? { preferredDate: date, preferredTime: time }
                : {}),
            });
          }}
        >
          <fieldset disabled={mutation.isPending} className="min-w-0 space-y-3">
            <p className="font-semibold">Request for {patientName}</p>
            {kind === "appointment" && (
              <label className="block">
                Request type
                <select
                  className="mt-1 block min-h-11 w-full rounded border p-2"
                  value={requestKind}
                  onChange={(e) => {
                    change();
                    setRequestKind(e.target.value as "cancel" | "reschedule");
                    setDate("");
                    setTime("");
                  }}
                >
                  <option value="reschedule">Change appointment time</option>
                  <option value="cancel">Cancel appointment</option>
                </select>
              </label>
            )}
            {requestKind === "reschedule" && (
              <>
                <p>
                  Preferred time ({timezone || "clinic local time"}); subject to
                  clinic availability and confirmation.
                </p>
                <div className="flex flex-wrap gap-3">
                  <label>
                    Preferred date
                    <input
                      required
                      type="date"
                      className="block min-h-11 rounded border p-2"
                      value={date}
                      onChange={(e) => {
                        change();
                        setDate(e.target.value);
                      }}
                    />
                  </label>
                  <label>
                    Preferred time
                    <input
                      required
                      type="time"
                      className="block min-h-11 rounded border p-2"
                      value={time}
                      onChange={(e) => {
                        change();
                        setTime(e.target.value);
                      }}
                    />
                  </label>
                </div>
              </>
            )}
            <label className="block">
              Reason
              <textarea
                required
                minLength={5}
                maxLength={2000}
                className="mt-1 block min-h-24 w-full rounded border p-2"
                value={reason}
                onChange={(e) => {
                  change();
                  setReason(e.target.value);
                }}
              />
            </label>
            <p className="text-gray-600">
              This sends a request to the clinic. It does not change your
              appointment or authorize medication. For urgent help, call the
              clinic.
            </p>
            {mutation.error && (
              <p role="alert" className="text-red-700">
                {mutation.error.message}
              </p>
            )}
            <div className="flex flex-wrap gap-2">
              <button
                className="min-h-11 rounded bg-primary px-4 text-primary-foreground"
                disabled={mutation.isPending}
              >
                Submit request
              </button>
              <button
                type="button"
                className="min-h-11 rounded border px-4"
                disabled={mutation.isPending}
                onClick={() => {
                  if (
                    !(reason || date || time) ||
                    window.confirm("Discard this unsent request?")
                  ) {
                    setOpen(false);
                    setReason("");
                    setDate("");
                    setTime("");
                    setOperationId(null);
                  }
                }}
              >
                Cancel
              </button>
            </div>
          </fieldset>
        </form>
      )}
    </div>
  );
}

export function OwnerRequestHistory({
  patientId,
  kind,
  timezone,
}: {
  patientId?: string;
  kind?: "appointment" | "refill";
  timezone?: string | null;
}) {
  const [offset, setOffset] = useState(0);
  const query = trpc.portal.getOwnerRequests.useQuery({
    patientId,
    kind,
    offset,
  });
  const rows = query.data?.slice(0, 50);
  if (query.error)
    return (
      <button
        className="min-h-11 underline"
        onClick={() => void query.refetch()}
      >
        Retry request history
      </button>
    );
  if (!rows?.length) return null;
  return (
    <section className="my-6 space-y-3">
      <h2 className="text-lg font-semibold">Request history</h2>
      {rows.map(({ request: r, patientName, medicationName }) => (
        <article key={r.id} className="rounded-xl border p-4 text-sm">
          <p className="font-semibold">
            {patientName} ·{" "}
            {r.kind === "refill"
              ? `Refill: ${medicationName || "prescription"}`
              : r.kind === "cancel"
                ? "Appointment cancellation"
                : "Appointment change"}
          </p>
          <p className="mt-1 capitalize">
            {r.state === "pending" ? "Awaiting clinic review" : r.state}
          </p>
          <p className="mt-1 text-gray-600">
            Submitted {formatPortalDateTime(r.submittedAt, undefined, timezone)}
          </p>
          {r.snapshot.startTime && (
            <p>
              Original visit:{" "}
              {formatPortalDateTime(r.snapshot.startTime, undefined, timezone)}
            </p>
          )}
          {r.preferredDate && (
            <p>
              Requested: {r.preferredDate} at {r.preferredTime} (
              {timezone || "clinic local time"})
            </p>
          )}
          <p className="mt-2 whitespace-pre-wrap">Your reason: {r.reason}</p>
          {r.decisionNote && (
            <p className="mt-2 whitespace-pre-wrap">
              Clinic decision: {r.decisionNote}
            </p>
          )}
          {r.decidedAt && (
            <p className="mt-1 text-gray-600">
              Reviewed {formatPortalDateTime(r.decidedAt, undefined, timezone)}
            </p>
          )}
          {r.result?.confirmationRequired && (
            <p>
              This time change required fresh clinic confirmation when approved.
              Check the appointment above for its current status.
            </p>
          )}
        </article>
      ))}
      <div className="flex gap-3">
        <button
          className="min-h-11 rounded border px-3"
          disabled={offset === 0 || query.isFetching}
          onClick={() => setOffset(Math.max(0, offset - 50))}
        >
          Previous requests
        </button>
        <button
          className="min-h-11 rounded border px-3"
          disabled={(query.data?.length ?? 0) <= 50 || query.isFetching}
          onClick={() => setOffset(offset + 50)}
        >
          More requests
        </button>
      </div>
    </section>
  );
}
