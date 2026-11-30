import type { ReceptionistEvent } from "@openpims/receptionist";

/** Replace an interrupted utterance without moving it after later speakers. */
export function currentTranscript<T extends { event: ReceptionistEvent }>(events: T[]): T[] {
  const items = new Map<string, T>();
  for (const row of events) {
    if (row.event.type === "transcript") items.set(row.event.itemId, row);
  }
  return [...items.values()].filter((row) => row.event.type === "transcript" && row.event.text.length > 0);
}

export function durationLabel(seconds: number | null | undefined): string {
  if (seconds == null) return "Not yet measured";
  const rounded = Math.max(0, Math.floor(seconds));
  return `${Math.floor(rounded / 60)}m ${rounded % 60}s`;
}

export function callStatusLabel(status: string): string {
  const labels: Record<string, string> = {
    active: "In progress",
    admitted: "Connecting",
    recovering: "Recovering",
    completed: "Completed",
    failed: "Interrupted",
    transferred: "Transferred to staff",
    duration_limit: "Call time limit reached",
    admission_revoked: "Receptionist stopped",
    recovered: "Recovered after interruption",
  };
  return labels[status] ?? status.replaceAll("_", " ");
}

export function callDateLabel(value: Date | string, timezone?: string): string {
  return new Intl.DateTimeFormat(undefined, {
    dateStyle: "medium",
    timeStyle: "short",
    ...(timezone ? { timeZone: timezone } : {}),
  }).format(new Date(value));
}
