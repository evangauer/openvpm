import { z } from "zod";
const observationDate = z.coerce.date().transform((date) => date.toISOString());
/** Only the displayed provenance is retained; raw charts and tool payloads are excluded. */
export const agentObservationSchema = z.object({
  patient: z.object({ name: z.string().max(300) }),
  timezone: z.string().max(100).nullable(),
  latestWeight: z
    .object({
      source: z.enum(["weight_history", "vitals"]),
      weightKg: z.string().max(30).nullable(),
      recordedAt: observationDate,
    })
    .nullable(),
  latestVitals: z.object({ recordedAt: observationDate }).nullable(),
});
export type AgentObservation = z.infer<typeof agentObservationSchema>;
export function projectAgentObservations(
  calls: Array<{ name: string; result?: unknown; error?: string | null }>,
): AgentObservation[] {
  return calls
    .filter((call) => call.name === "get_patient_summary" && !call.error)
    .flatMap((call) => {
      const parsed = agentObservationSchema.safeParse(call.result);
      return parsed.success ? [parsed.data] : [];
    })
    .slice(-4);
}
