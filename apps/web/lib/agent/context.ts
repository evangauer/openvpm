import { z } from "zod";

export const AGENT_CONTEXT_LIMIT = 12;
export const AGENT_HISTORY_MESSAGE_MAX_LENGTH = 12_000;
export const agentReferenceSchema = z.object({
  kind: z.enum(["patient", "client", "appointment"]),
  id: z.string().guid(),
  tool: z.enum([
    "find_client",
    "find_patients",
    "get_patient_summary",
    "list_appointments",
    "book_appointment",
    "record_vital_signs",
    "list_overdue_vaccinations",
    "list_treatment_plans",
  ]),
});
export const agentConversationContextSchema = z.object({
  references: z.array(agentReferenceSchema).max(AGENT_CONTEXT_LIMIT),
  selectedPatientId: z.string().guid().nullable().default(null),
});
export type AgentReference = z.infer<typeof agentReferenceSchema>;
export type AgentConversationContext = z.infer<
  typeof agentConversationContextSchema
>;
export type AgentEntity = AgentReference & {
  label: string;
  patientId?: string;
  clientId?: string;
  ownerName?: string;
  species?: string;
  startTime?: string;
};
export const EMPTY_AGENT_CONTEXT: AgentConversationContext = {
  references: [],
  selectedPatientId: null,
};

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object"
    ? (value as Record<string, unknown>)
    : {};
}

/** Only typed references survive between turns. Never replay client-supplied clinical facts. */
export function collectAgentReferences(
  previous: AgentReference[],
  calls: Array<{
    name: string;
    input: unknown;
    result?: unknown;
    error?: string | null;
  }>,
): AgentReference[] {
  const refs = [...previous];
  for (const call of calls) {
    const result = record(call.result);
    if (call.error || result.error || call.result == null) continue;
    const add = (kind: AgentReference["kind"], id: unknown) => {
      const parsed = agentReferenceSchema.safeParse({
        kind,
        id,
        tool: call.name,
      });
      if (parsed.success) refs.push(parsed.data);
    };
    const rows = Array.isArray(call.result)
      ? call.result.map(record)
      : [result];
    if (call.name === "find_client") rows.forEach((r) => add("client", r.id));
    if (call.name === "find_patients")
      rows.forEach((r) => add("patient", r.id));
    if (call.name === "get_patient_summary")
      add("patient", record(result.patient).id);
    if (call.name === "list_appointments" || call.name === "book_appointment") {
      rows.forEach((r) => {
        add("appointment", r.id);
        add("patient", r.patientId);
      });
    }
    if (["record_vital_signs", "list_treatment_plans"].includes(call.name))
      add("patient", record(call.input).patientId);
    if (call.name === "list_overdue_vaccinations")
      rows.forEach((r) => add("patient", r.patientId));
  }
  // Preserve all ambiguous matches, within a bounded trailing window; never select one implicitly.
  const unique = new Map<string, AgentReference>();
  for (const ref of refs) {
    const key = `${ref.kind}:${ref.id}`;
    unique.delete(key);
    unique.set(key, ref);
  }
  return [...unique.values()].slice(-AGENT_CONTEXT_LIMIT);
}

export function agentWriteTargetError(
  args: unknown,
  selection: { required: boolean; patientId?: string | null },
): string | null {
  if (!selection.required) return null;
  if (!selection.patientId)
    return "Select the intended patient above the conversation before enabling writes.";
  if (record(args).patientId !== selection.patientId)
    return "The tool patient does not match the patient explicitly selected for this run.";
  return null;
}
