import { and, eq, inArray, isNull } from "drizzle-orm";
import { appointments, clients, patients } from "@openpims/db";
import type { AgentToolContext } from "./tools";
import type { AgentEntity, AgentReference } from "./context";

/** Rehydrate retained identifiers in three bounded queries, under current tenant and ownership. */
export async function resolveAgentReferences(
  ctx: AgentToolContext,
  refs: AgentReference[],
): Promise<AgentEntity[]> {
  const ids = (kind: AgentReference["kind"]) =>
    refs.filter((ref) => ref.kind === kind).map((ref) => ref.id);
  const clientIds = ids("client"),
    patientIds = ids("patient"),
    appointmentIds = ids("appointment");
  const [clientRows, patientRows, appointmentRows] = await Promise.all([
    clientIds.length
      ? ctx.db
          .select({
            id: clients.id,
            first: clients.firstName,
            last: clients.lastName,
          })
          .from(clients)
          .where(
            and(
              eq(clients.practiceId, ctx.practiceId),
              inArray(clients.id, clientIds),
              isNull(clients.deletedAt),
            ),
          )
      : [],
    patientIds.length
      ? ctx.db
          .select({
            id: patients.id,
            name: patients.name,
            species: patients.species,
            clientId: clients.id,
            first: clients.firstName,
            last: clients.lastName,
          })
          .from(patients)
          .innerJoin(
            clients,
            and(
              eq(clients.id, patients.clientId),
              eq(clients.practiceId, ctx.practiceId),
              isNull(clients.deletedAt),
            ),
          )
          .where(
            and(
              inArray(patients.id, patientIds),
              eq(patients.practiceId, ctx.practiceId),
              isNull(patients.deletedAt),
            ),
          )
      : [],
    appointmentIds.length
      ? ctx.db
          .select({
            id: appointments.id,
            start: appointments.startTime,
            patientId: patients.id,
            name: patients.name,
            species: patients.species,
            clientId: clients.id,
            first: clients.firstName,
            last: clients.lastName,
          })
          .from(appointments)
          .innerJoin(
            patients,
            and(
              eq(patients.id, appointments.patientId),
              eq(patients.clientId, appointments.clientId),
              eq(patients.practiceId, ctx.practiceId),
              isNull(patients.deletedAt),
            ),
          )
          .innerJoin(
            clients,
            and(
              eq(clients.id, appointments.clientId),
              eq(clients.practiceId, ctx.practiceId),
              isNull(clients.deletedAt),
            ),
          )
          .where(
            and(
              inArray(appointments.id, appointmentIds),
              eq(appointments.practiceId, ctx.practiceId),
              isNull(appointments.deletedAt),
            ),
          )
      : [],
  ]);
  return refs.flatMap((ref): AgentEntity[] => {
    if (ref.kind === "client") {
      const row = clientRows.find((r) => r.id === ref.id);
      return row
        ? [{ ...ref, label: [row.first, row.last].filter(Boolean).join(" ") }]
        : [];
    }
    if (ref.kind === "patient") {
      const row = patientRows.find((r) => r.id === ref.id);
      return row
        ? [
            {
              ...ref,
              label: row.name,
              species: row.species,
              patientId: row.id,
              clientId: row.clientId,
              ownerName: [row.first, row.last].filter(Boolean).join(" "),
            },
          ]
        : [];
    }
    const row = appointmentRows.find((r) => r.id === ref.id);
    return row
      ? [
          {
            ...ref,
            label: row.name,
            patientId: row.patientId,
            clientId: row.clientId,
            species: row.species,
            ownerName: [row.first, row.last].filter(Boolean).join(" "),
            startTime: row.start.toISOString(),
          },
        ]
      : [];
  });
}
