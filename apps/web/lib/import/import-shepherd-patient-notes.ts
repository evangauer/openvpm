import { createHash } from "node:crypto";
import { and, eq, isNull } from "drizzle-orm";
import {
  auditLog,
  clients,
  clinicalNotes,
  patients,
  practices,
  users,
} from "@openpims/db";
import type { Database } from "@openpims/db/client";
import { withTenant } from "@/lib/tenant-db";
import type { ShepherdBundleRows } from "./shepherd-core-adapter";
import {
  planShepherdPatientNotes,
  type NoteReviews,
} from "./shepherd-patient-notes";

// Use the chart's existing operation ID for retry safety. Exclude mutable
// fields (including patient) so a reassignment cannot silently add a new note.
function operationId(practiceId: string, sourceId: string) {
  const hash = createHash("sha256")
    .update(JSON.stringify(["shepherd.patient_note", practiceId, sourceId]))
    .digest("hex");
  return [
    hash.slice(0, 8),
    hash.slice(8, 12),
    "8" + hash.slice(13, 16),
    "a" + hash.slice(17, 20),
    hash.slice(20, 32),
  ].join("-");
}

/** Operator only. Supply authenticated tenant and reviewer IDs, never CSV values. */
export async function importShepherdPatientNotes(
  db: Database,
  practiceId: string,
  reviewerId: string,
  bundle: ShepherdBundleRows,
  reviews: NoteReviews,
) {
  const plan = planShepherdPatientNotes(bundle, reviews);
  return withTenant(
    db,
    practiceId,
    async (tx) => {
      const [reviewer] = await tx
        .select({ id: users.id })
        .from(users)
        .innerJoin(practices, eq(practices.id, users.practiceId))
        .where(
          and(
            eq(practices.id, practiceId),
            isNull(practices.deletedAt),
            eq(practices.recoveryHold, false),
            eq(users.id, reviewerId),
            eq(users.role, "admin"),
            isNull(users.deletedAt),
          ),
        )
        .for("share");
      if (!reviewer)
        throw new Error("Active clinic and administrator review required");

      const counts = {
        sourceRows: plan.length,
        inserted: 0,
        unchanged: 0,
        excluded: 0,
        pending: 0,
        conflicts: 0,
      };
      for (const row of plan) {
        if (row.status === "excluded" || row.status === "deleted") {
          counts.excluded++;
          continue;
        }
        if (row.status !== "approved") {
          counts.pending++;
          continue;
        }
        const matches = await tx
          .select({ id: patients.id })
          .from(patients)
          .innerJoin(clients, eq(clients.id, patients.clientId))
          .where(
            and(
              eq(patients.practiceId, practiceId),
              eq(clients.practiceId, practiceId),
              eq(patients.externalSource, "shepherd"),
              eq(clients.externalSource, "shepherd"),
              eq(patients.externalId, row.patientid),
              eq(clients.externalId, row.owner),
              isNull(patients.deletedAt),
              isNull(clients.deletedAt),
            ),
          )
          .limit(2)
          .for("share");
        const patient = matches[0];
        if (!patient || matches.length !== 1) {
          counts.pending++;
          continue;
        }
        const id = operationId(practiceId, row.id);
        const [inserted] = await tx
          .insert(clinicalNotes)
          .values({
            id,
            patientId: patient.id,
            practiceId,
            authorId: reviewer.id,
            content: row.content,
            createdAt: row.createdAt,
            isChartNote: true,
            noteType: "general",
          })
          .onConflictDoNothing({ target: clinicalNotes.id })
          .returning({ id: clinicalNotes.id });
        if (!inserted) {
          const [same] = await tx
            .select({ id: clinicalNotes.id })
            .from(clinicalNotes)
            .where(
              and(
                eq(clinicalNotes.practiceId, practiceId),
                eq(clinicalNotes.id, id),
                eq(clinicalNotes.patientId, patient.id),
                eq(clinicalNotes.isChartNote, true),
                eq(clinicalNotes.noteType, "general"),
                eq(clinicalNotes.content, row.content),
                eq(clinicalNotes.createdAt, row.createdAt),
                isNull(clinicalNotes.deletedAt),
              ),
            );
          if (same) counts.unchanged++;
          else counts.conflicts++;
          continue;
        }
        await tx
          .insert(auditLog)
          .values({
            practiceId,
            userId: reviewer.id,
            action: "created",
            entityType: "clinical_note",
            entityId: id,
            changes: {
              patientId: patient.id,
              noteType: "general",
              source: "shepherd",
            },
          });
        counts.inserted++;
      }
      return counts;
    },
    { isolationLevel: "serializable" },
  );
}
