import { z } from "zod";
import type { OwnerAftercareSnapshot } from "@openpims/db";
const nullableText = (max: number) => z.string().max(max).nullable();
export const ownerAftercareSnapshotSchema = z
  .object({
    formatVersion: z.literal(1),
    practiceName: z.string().min(1).max(300),
    practicePhone: nullableText(100),
    practiceEmail: nullableText(320),
    patientName: z.string().min(1).max(300),
    species: z.string().max(80),
    clientName: z.string().min(1).max(600),
    visitAt: z.string().datetime(),
    timezone: nullableText(100).refine((value) => {
      if (value === null) return true;
      try {
        new Intl.DateTimeFormat("en-US", { timeZone: value });
        return true;
      } catch {
        return false;
      }
    }, "Valid IANA timezone required"),
    clinicalFinalizedAt: z.string().datetime(),
    clinicalFinalizerName: z.string().min(1).max(300),
    diagnosis: nullableText(5000),
    instructions: z.array(z.string().max(12000)).max(5000),
    warningSigns: nullableText(8000),
    medications: z
      .array(
        z
          .object({
            name: z.string().max(500),
            dosage: z.string().max(2000),
            frequency: z.string().max(2000),
            instructions: nullableText(8000),
          })
          .strict(),
      )
      .max(300),
    followUpDate: nullableText(100),
    followUpNotes: nullableText(8000),
  })
  .strict();

/** PDF and owner screen share exactly the reviewed, frozen owner-facing fields. */
export function aftercarePdfData(snapshot: OwnerAftercareSnapshot) {
  const s = ownerAftercareSnapshotSchema.parse(snapshot);
  const visitDate = new Intl.DateTimeFormat("en-US", {
    dateStyle: "long",
    timeStyle: "short",
    timeZone: s.timezone ?? "UTC",
  }).format(new Date(s.visitAt));
  return {
    practiceName: s.practiceName,
    practicePhone: s.practicePhone ?? undefined,
    practiceEmail: s.practiceEmail ?? undefined,
    patientName: s.patientName,
    species: s.species,
    clientName: s.clientName,
    visitDate: `${visitDate} (${s.timezone ?? "UTC"})`,
    doctorName: s.clinicalFinalizerName,
    diagnosis: s.diagnosis ?? undefined,
    medications: s.medications.map((med) => ({
      ...med,
      instructions: med.instructions ?? undefined,
    })),
    instructions: s.instructions,
    followUpDate: s.followUpDate ?? undefined,
    followUpNotes: s.followUpNotes ?? undefined,
    emergencyNotes: s.warningSigns ?? undefined,
  };
}

export function ownerFollowUpText(
  source: {
    followUpScheduledAt: Date | string | null;
    followUpDisposition: string | null;
    followUpDueDate: string | null;
  },
  timezone: string | null,
): string | null {
  if (source.followUpScheduledAt)
    return (
      new Intl.DateTimeFormat("en-US", {
        dateStyle: "long",
        timeStyle: "short",
        timeZone: timezone ?? "UTC",
      }).format(new Date(source.followUpScheduledAt)) +
      ` (${timezone ?? "UTC"})`
    );
  return source.followUpDisposition === "needed" && source.followUpDueDate
    ? `Needed by ${source.followUpDueDate}`
    : null;
}
