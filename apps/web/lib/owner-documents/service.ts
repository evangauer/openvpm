import { createHash } from "node:crypto";
import { and, desc, eq, isNull } from "drizzle-orm";
import { TRPCError } from "@trpc/server";
import {
  appointments,
  clients,
  files,
  ownerDocumentShares,
  patients,
  practices,
  visitCloseouts,
  type OwnerAftercareSnapshot,
} from "@openpims/db";
import type { Database } from "@openpims/db/client";
import { ownerAftercareSnapshotSchema, ownerFollowUpText } from "./snapshot";

export function ownerDocumentHash(value: unknown) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}
export function aftercareSnapshotHash(value: unknown) {
  return ownerDocumentHash(ownerAftercareSnapshotSchema.parse(value));
}
export const shareNotFound = () =>
  new TRPCError({ code: "NOT_FOUND", message: "Shared document not found" });

export async function getAftercareSource(
  db: Pick<Database, "select">,
  practiceId: string,
  appointmentId: string,
) {
  const [row] = await db
    .select({
      closeout: visitCloseouts,
      patient: patients,
      client: clients,
      visitAt: appointments.startTime,
      practiceName: practices.name,
      phone: practices.phone,
      email: practices.email,
      timezone: practices.timezone,
    })
    .from(visitCloseouts)
    .innerJoin(
      appointments,
      and(
        eq(appointments.id, visitCloseouts.appointmentId),
        eq(appointments.practiceId, practiceId),
        isNull(appointments.deletedAt),
      ),
    )
    .innerJoin(
      patients,
      and(
        eq(patients.id, appointments.patientId),
        eq(patients.practiceId, practiceId),
        eq(patients.clientId, appointments.clientId),
        isNull(patients.deletedAt),
      ),
    )
    .innerJoin(
      clients,
      and(
        eq(clients.id, patients.clientId),
        eq(clients.practiceId, practiceId),
        isNull(clients.deletedAt),
      ),
    )
    .innerJoin(
      practices,
      and(
        eq(practices.id, visitCloseouts.practiceId),
        isNull(practices.deletedAt),
      ),
    )
    .where(
      and(
        eq(visitCloseouts.practiceId, practiceId),
        eq(visitCloseouts.appointmentId, appointmentId),
        isNull(visitCloseouts.deletedAt),
      ),
    )
    .limit(1);
  if (!row) throw shareNotFound();
  const c = row.closeout;
  if (
    !c.clinicalFinalizedAt ||
    !c.clinicalFinalizedBy ||
    !c.clinicalFinalizerName
  )
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message:
        "Finalize the clinical handoff before reviewing it for owner sharing.",
    });
  // An amendment draft never replaces the operative signed content here.
  const snapshot: OwnerAftercareSnapshot = ownerAftercareSnapshotSchema.parse({
    formatVersion: 1,
    practiceName: row.practiceName,
    practicePhone: row.phone,
    practiceEmail: row.email,
    patientName: row.patient.name,
    species: row.patient.species,
    clientName: [row.client.firstName, row.client.lastName]
      .filter(Boolean)
      .join(" "),
    visitAt: row.visitAt.toISOString(),
    timezone: row.timezone,
    clinicalFinalizedAt: c.clinicalFinalizedAt.toISOString(),
    clinicalFinalizerName: c.clinicalFinalizerName,
    diagnosis: c.diagnosisSummary,
    instructions: c.dischargeInstructions
      ? c.dischargeInstructions
          .split(/\n+/)
          .map((s) => s.trim())
          .filter(Boolean)
      : c.noInstructionsReason
        ? [`No additional home-care instructions: ${c.noInstructionsReason}`]
        : [],
    warningSigns: c.warningSigns,
    medications: c.medicationSnapshot.map((m) => ({
      name: m.medicationName,
      dosage: m.dosage,
      frequency: m.frequency,
      instructions: m.instructions,
    })),
    followUpDate: ownerFollowUpText(c, row.timezone),
    followUpNotes: c.followUpNotes,
  });
  return {
    closeoutId: c.id,
    patientId: row.patient.id,
    clientId: row.client.id,
    appointmentId,
    revision: c.revision,
    sourceFinalizedAt: c.clinicalFinalizedAt,
    snapshot,
    contentHash: aftercareSnapshotHash(snapshot),
  };
}

export async function loadOwnerShare(
  db: Pick<Database, "select">,
  identity: { practiceId: string; id: string },
  shareId: string,
) {
  const [row] = await db
    .select({
      share: ownerDocumentShares,
      patientName: patients.name,
      species: patients.species,
      clientFirstName: clients.firstName,
      clientLastName: clients.lastName,
    })
    .from(ownerDocumentShares)
    .innerJoin(
      patients,
      and(
        eq(patients.id, ownerDocumentShares.patientId),
        eq(patients.practiceId, identity.practiceId),
        eq(patients.clientId, identity.id),
        isNull(patients.deletedAt),
      ),
    )
    .innerJoin(
      clients,
      and(
        eq(clients.id, ownerDocumentShares.clientId),
        eq(clients.practiceId, identity.practiceId),
        isNull(clients.deletedAt),
      ),
    )
    .innerJoin(
      practices,
      and(eq(practices.id, identity.practiceId), isNull(practices.deletedAt)),
    )
    .where(
      and(
        eq(ownerDocumentShares.id, shareId),
        eq(ownerDocumentShares.practiceId, identity.practiceId),
        eq(ownerDocumentShares.clientId, identity.id),
        isNull(ownerDocumentShares.revokedAt),
      ),
    )
    .limit(1)
    .for("share", { of: ownerDocumentShares });
  if (!row) throw shareNotFound();
  if (row.share.kind === "aftercare") {
    const parsed = ownerAftercareSnapshotSchema.safeParse(row.share.snapshot);
    if (
      !parsed.success ||
      aftercareSnapshotHash(parsed.data) !== row.share.contentHash
    )
      throw shareNotFound();
  }
  return {
    ...row.share,
    patientName: row.patientName,
    species: row.species,
    clientName: `${row.clientFirstName} ${row.clientLastName}`.trim(),
  };
}

export async function lastOwnerShare(
  db: Pick<Database, "select">,
  practiceId: string,
  target:
    | { kind: "aftercare"; closeoutId: string }
    | { kind: "document"; fileId: string },
) {
  const [row] = await db
    .select()
    .from(ownerDocumentShares)
    .where(
      and(
        eq(ownerDocumentShares.practiceId, practiceId),
        eq(ownerDocumentShares.kind, target.kind),
        target.kind === "aftercare"
          ? eq(ownerDocumentShares.closeoutId, target.closeoutId)
          : eq(ownerDocumentShares.fileId, target.fileId),
      ),
    )
    .orderBy(desc(ownerDocumentShares.version))
    .limit(1);
  return row ?? null;
}
export function fileShareHash(
  file: Pick<
    typeof files.$inferSelect,
    | "id"
    | "patientId"
    | "appointmentId"
    | "fileKey"
    | "fileName"
    | "mimeType"
    | "checksumSha256"
    | "fileSizeBytes"
    | "objectVersionId"
  >,
  title: string,
) {
  return ownerDocumentHash({
    fileId: file.id,
    patientId: file.patientId,
    appointmentId: file.appointmentId,
    fileKey: file.fileKey,
    fileName: file.fileName,
    mimeType: file.mimeType,
    checksum: file.checksumSha256,
    size: file.fileSizeBytes,
    version: file.objectVersionId,
    title,
  });
}
