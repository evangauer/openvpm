import type { ReceptionistEvent } from "@openpims/receptionist";

/** Replace an interrupted utterance without moving it after later speakers. */
export function currentTranscript<T extends { event: ReceptionistEvent }>(
  events: T[],
): T[] {
  const items = new Map<string, T>();
  for (const row of events) {
    if (row.event.type === "transcript") items.set(row.event.itemId, row);
  }
  return [...items.values()].filter(
    (row) => row.event.type === "transcript" && row.event.text.length > 0,
  );
}

export function durationLabel(seconds: number | null | undefined): string {
  if (seconds == null) return "Not yet measured";
  const rounded = Math.max(0, Math.floor(seconds));
  return `${Math.floor(rounded / 60)}m ${rounded % 60}s`;
}

export function callStatusLabel(status: string): string {
  const labels: Record<string, string> = {
    active: "Call in progress",
    admitted: "Connecting call",
    recovering: "Call recovery pending",
    completed: "Call completed",
    ended: "Call ended",
    failed: "Interrupted",
    transferred: "Transferred to staff",
    duration_limit: "Call time limit reached",
    admission_revoked: "Receptionist stopped",
    recovered: "Recovered after interruption",
  };
  return labels[status] ?? status.replaceAll("_", " ");
}

export function callDateLabel(value: Date | string, timezone?: string): string {
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return "Date unavailable";
  return new Intl.DateTimeFormat(undefined, {
    dateStyle: "medium",
    timeStyle: "short",
    ...(timezone ? { timeZone: timezone } : {}),
  }).format(date);
}

export function followupLabel(status: string): string {
  return status === "done"
    ? "Done"
    : status === "in_progress"
      ? "In progress"
      : "Needs review";
}

export function callIdentity(
  events: { event: ReceptionistEvent }[],
  callerNumber: string | null,
) {
  const captured = events.filter(
    (row) =>
      row.event.type === "message" || row.event.type === "appointment_request",
  );
  const latest = captured.at(-1)?.event;
  const details =
    latest?.type === "message" || latest?.type === "appointment_request"
      ? latest
      : null;
  // A confirmed callback number in the saved request takes precedence over
  // caller ID. Never extract names or phone numbers from free-form transcripts.
  return {
    name: details?.callerName || callerNumber || "Unknown caller",
    callbackNumber: details?.callbackNumber ?? callerNumber,
    petName: details?.petName ?? null,
  };
}

export function callPreview(call: {
  preview: string | null;
  status: string;
  requestCount: number;
  messageCount: number;
}) {
  if (call.preview?.trim()) return call.preview.trim();
  if (call.status === "active")
    return "Call in progress. Saved requests will appear as the conversation continues.";
  if (call.status === "recovering")
    return "Call recovery is pending. Review any saved information before following up.";
  if (call.requestCount)
    return "Appointment request received. Staff confirmation is needed.";
  if (call.messageCount) return "A message is ready for the team.";
  return "No structured message saved. Open the transcript to review the call.";
}

export function attentionCopy(
  call: {
    status: string;
    terminalReason: string | null;
    needsAttention: boolean;
  },
  events: { event: ReceptionistEvent }[] = [],
) {
  const reconciliation = events
    .filter((row) => row.event.type === "reconciliation")
    .at(-1)?.event;
  const manuallySettled =
    call.status === "ended" && reconciliation?.type === "reconciliation";
  if (manuallySettled && reconciliation.outcome === "transferred") return null;
  const transfer = events
    .filter((row) => row.event.type === "transfer")
    .at(-1)?.event;
  if (
    !manuallySettled &&
    transfer?.type === "transfer" &&
    (transfer.state === "unknown" ||
      (transfer.state === "requested" && call.status !== "active"))
  ) {
    return {
      title: "Check the staff transfer",
      description:
        "The handoff has not been confirmed. Check with your team before calling the caller back; they may already be speaking with staff.",
    };
  }
  if (call.status === "recovering")
    return {
      title: "Call recovery needs attention",
      description:
        "The phone service is reconciling this call. Review saved information and coordinate any follow-up with your team. Marking a follow-up done does not end a call or release its usage reservation.",
    };
  if (
    !manuallySettled &&
    transfer?.type === "transfer" &&
    transfer.state === "failed"
  )
    return {
      title: "The staff transfer did not connect",
      description:
        "Review any message the receptionist saved after the transfer attempt and arrange follow-up with the caller.",
    };
  if (call.terminalReason === "failed")
    return {
      title: "This call ended unexpectedly",
      description:
        "The conversation may be incomplete. Check the saved messages and transcript, then assign someone to follow up.",
    };
  if (call.terminalReason === "duration_limit")
    return {
      title: "The call reached its time limit",
      description:
        "Check whether the caller's request was fully captured and follow up if they still need help.",
    };
  if (call.terminalReason === "admission_revoked")
    return {
      title: "Receptionist answering stopped during this call",
      description:
        "Review the caller's request and contact them if they were not connected to staff.",
    };
  if (call.terminalReason === "recovered")
    return {
      title: "This call was recovered after an interruption",
      description:
        "Some call details may be incomplete. Confirm important information with the caller before closing the follow-up.",
    };
  if (call.needsAttention)
    return {
      title: "Review this call with your team",
      description:
        "A call or transfer needs attention. Review the saved evidence and check with staff before following up.",
    };
  return null;
}

export function transcriptText(events: { event: ReceptionistEvent }[]): string {
  return currentTranscript(events)
    .map(({ event }) =>
      event.type === "transcript"
        ? `${event.role === "caller" ? "Caller" : "AI receptionist"}: ${event.text}`
        : "",
    )
    .join("\n\n");
}

export function receptionistCallPath(id: string | null): string {
  const query = new URLSearchParams({ tab: "calls" });
  if (id) query.set("call", id);
  return `/receptionist?${query}`;
}

export function validCallId(value: string | null): value is string {
  return Boolean(
    value &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
      value,
    ),
  );
}

/** Keep a staff member on an existing page after the open queue shrinks. */
export function callPageOffset(
  offset: number,
  total: number,
  pageSize: number,
) {
  return offset < total
    ? offset
    : Math.floor(Math.max(0, total - 1) / pageSize) * pageSize;
}
