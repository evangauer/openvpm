import React from "react";
import { agentObservationSchema } from "@/lib/agent/observations";
export function AgentObservations({ result }: { result: unknown }) {
  const parsed = agentObservationSchema.safeParse(result);
  if (!parsed.success) return null;
  const { patient, timezone, latestWeight, latestVitals } = parsed.data;
  const format = (value: string) => {
    const date = new Date(value);
    try {
      return new Intl.DateTimeFormat("en-US", {
        dateStyle: "medium",
        timeStyle: "short",
        timeZone: timezone ?? "UTC",
      }).format(date);
    } catch {
      return date.toISOString();
    }
  };
  return (
    <div
      className="my-2 rounded-lg border p-2 text-xs"
      aria-label={`Chart sources for ${patient.name}`}
    >
      <p className="font-medium">Chart sources · {patient.name}</p>
      <p>Dates: {timezone ?? "UTC (practice timezone unavailable)"}</p>
      <p>
        {latestWeight
          ? `${latestWeight.weightKg} kg · ${latestWeight.source === "weight_history" ? "Weight history" : "Vitals"} · ${format(latestWeight.recordedAt)}`
          : "No current recorded weight."}
      </p>
      <p>
        {latestVitals
          ? `Latest vitals · ${format(latestVitals.recordedAt)}`
          : "No current vitals recorded."}
      </p>
    </div>
  );
}
