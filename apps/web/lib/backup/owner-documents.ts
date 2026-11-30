import {
  aftercareSnapshotHash,
  fileShareHash,
} from "../owner-documents/service";
import {
  ownerAftercareSnapshotSchema,
  ownerFollowUpText,
} from "../owner-documents/snapshot";

type Row = Record<string, unknown>;
const object = (v: unknown): v is Row =>
  Boolean(v && typeof v === "object" && !Array.isArray(v));
const time = (v: unknown) =>
  v instanceof Date
    ? v.getTime()
    : typeof v === "string"
      ? new Date(v).getTime()
      : NaN;
const text = (v: unknown, max: number) =>
  typeof v === "string" && v.trim().length > 0 && v.length <= max;
const same = (a: unknown, b: unknown) =>
  JSON.stringify(a) === JSON.stringify(b);

/** Validate portable historical evidence before the recovery workflow writes anything. */
export function validateOwnerDocumentEvidence(backup: Row): string[] {
  const rows = (key: string): Row[] =>
    Array.isArray(backup[key]) ? backup[key].filter(object) : [];
  const map = (key: string) => new Map(rows(key).map((row) => [row.id, row]));
  const shares = map("ownerDocumentShares"),
    pets = map("patients"),
    clients = map("clients"),
    visits = map("appointments"),
    closeouts = map("visitCloseouts"),
    files = map("files"),
    users = map("users");
  const errors: string[] = [],
    operations = new Set<unknown>(),
    versions = new Set<string>();
  for (const row of rows("ownerDocumentShares")) {
    const fail = (message: string) =>
      errors.push(`ownerDocumentShares[${String(row.id)}] ${message}`);
    const pet = pets.get(row.patientId),
      client = clients.get(row.clientId),
      visit = visits.get(row.appointmentId);
    if (
      row.practiceId !== backup.practiceId ||
      !pet ||
      pet.practiceId !== row.practiceId ||
      pet.clientId !== row.clientId ||
      !client ||
      client.practiceId !== row.practiceId
    )
      fail("must retain the exact practice, patient and household.");
    if (
      !text(row.title, 255) ||
      !text(row.publisherName, 255) ||
      users.get(row.publishedBy)?.practiceId !== row.practiceId ||
      !Number.isFinite(time(row.publishedAt)) ||
      !/^[0-9a-f]{64}$/.test(String(row.contentHash))
    )
      fail("has invalid publication attribution or content hash.");
    if (typeof row.operationId !== "string" || operations.has(row.operationId))
      fail("has a missing or duplicate publication operation.");
    operations.add(row.operationId);
    if (!Number.isInteger(row.version) || Number(row.version) < 1)
      fail("requires a positive integer version.");
    const versionKey = `${row.kind}:${row.closeoutId ?? row.fileId}:${row.version}`;
    if (versions.has(versionKey)) fail("duplicates a source version.");
    versions.add(versionKey);
    if (row.previousShareId == null) {
      if (row.version !== 1) fail("first publication must be version one.");
    } else {
      const previous = shares.get(row.previousShareId);
      if (
        !previous ||
        previous.id === row.id ||
        previous.practiceId !== row.practiceId ||
        previous.patientId !== row.patientId ||
        previous.clientId !== row.clientId ||
        previous.kind !== row.kind ||
        previous.closeoutId !== row.closeoutId ||
        previous.fileId !== row.fileId ||
        previous.appointmentId !== row.appointmentId ||
        Number(previous.version) + 1 !== row.version ||
        time(previous.publishedAt) > time(row.publishedAt)
      )
        fail("must retain an ordered, same-source publication history.");
    }
    if (
      row.appointmentId != null &&
      (!visit ||
        visit.practiceId !== row.practiceId ||
        visit.patientId !== row.patientId ||
        visit.clientId !== row.clientId)
    )
      fail("visit does not match the publication identity.");
    if (row.revokedAt == null) {
      if (row.revokedBy != null || row.revokeReason != null)
        fail("has incomplete revocation attribution.");
    } else if (
      !Number.isFinite(time(row.revokedAt)) ||
      time(row.revokedAt) < time(row.publishedAt) ||
      users.get(row.revokedBy)?.practiceId !== row.practiceId ||
      !text(row.revokeReason, 2000) ||
      String(row.revokeReason).trim().length < 5
    )
      fail("has invalid historical revocation attribution.");
    if (row.kind === "aftercare") {
      const closeout = closeouts.get(row.closeoutId),
        parsed = ownerAftercareSnapshotSchema.safeParse(row.snapshot);
      if (
        !closeout ||
        closeout.practiceId !== row.practiceId ||
        closeout.appointmentId !== row.appointmentId ||
        !visit ||
        !Number.isFinite(time(row.sourceFinalizedAt)) ||
        time(row.sourceFinalizedAt) > time(row.publishedAt) ||
        [
          row.fileId,
          row.fileKey,
          row.fileName,
          row.mimeType,
          row.fileChecksum,
          row.fileSizeBytes,
          row.fileVersionId,
        ].some((v) => v != null)
      )
        fail("has invalid aftercare source evidence.");
      if (!parsed.success) {
        fail("requires a bounded allowlisted owner snapshot.");
        continue;
      }
      const snapshot = parsed.data;
      if (
        aftercareSnapshotHash(snapshot) !== row.contentHash ||
        time(snapshot.clinicalFinalizedAt) !== time(row.sourceFinalizedAt) ||
        time(snapshot.visitAt) !== time(visit?.startTime)
      )
        fail("snapshot identity, finalization or hash does not match.");
      const historical = Array.isArray(closeout?.amendmentHistory)
        ? closeout.amendmentHistory.filter(object)
        : [];
      const source = [closeout, ...historical].find(
        (value) =>
          value &&
          time(value.clinicalFinalizedAt) === time(row.sourceFinalizedAt),
      );
      if (!source) {
        fail(
          "finalization is absent from current or historical clinical evidence.",
        );
        continue;
      }
      const instructions =
        typeof source.dischargeInstructions === "string" &&
        source.dischargeInstructions
          ? source.dischargeInstructions
              .split(/\n+/)
              .map((s) => s.trim())
              .filter(Boolean)
          : source.noInstructionsReason
            ? [
                `No additional home-care instructions: ${source.noInstructionsReason}`,
              ]
            : [];
      const medications = Array.isArray(source.medicationSnapshot)
        ? source.medicationSnapshot.filter(object).map((m) => ({
            name: m.medicationName,
            dosage: m.dosage,
            frequency: m.frequency,
            instructions: m.instructions,
          }))
        : [];
      try {
        const expectedFollowUp = ownerFollowUpText(
          {
            followUpScheduledAt: source.followUpScheduledAt as
              | Date
              | string
              | null,
            followUpDisposition: String(source.followUpDisposition),
            followUpDueDate: source.followUpDueDate as string | null,
          },
          snapshot.timezone,
        );
        if (snapshot.followUpDate !== expectedFollowUp)
          fail("follow-up differs from its finalized clinical source.");
      } catch {
        fail("follow-up source is invalid.");
      }
      if (
        snapshot.diagnosis !== (source.diagnosisSummary ?? null) ||
        snapshot.warningSigns !== (source.warningSigns ?? null) ||
        snapshot.followUpNotes !== (source.followUpNotes ?? null) ||
        snapshot.clinicalFinalizerName !== source.clinicalFinalizerName ||
        !same(snapshot.instructions, instructions) ||
        !same(snapshot.medications, medications)
      )
        fail("snapshot differs from its finalized clinical source.");
    } else if (row.kind === "document") {
      const file = files.get(row.fileId);
      if (
        !file ||
        file.practiceId !== row.practiceId ||
        file.patientId !== row.patientId ||
        (file.appointmentId ?? null) !== (row.appointmentId ?? null) ||
        row.closeoutId != null ||
        row.snapshot != null ||
        row.sourceFinalizedAt != null ||
        !text(row.fileKey, 512) ||
        !text(row.fileName, 255) ||
        !text(row.mimeType, 128) ||
        !/^[0-9a-f]{64}$/.test(String(row.fileChecksum)) ||
        !Number.isInteger(row.fileSizeBytes) ||
        Number(row.fileSizeBytes) <= 0 ||
        (row.fileVersionId != null && !text(row.fileVersionId, 255))
      )
        fail("has invalid pinned document evidence.");
      // The portable manifest deliberately omits storage versions and restores unverified.
      // Preserve the original publication pin; runtime reconciliation must match it.
      const hash = fileShareHash(
        {
          id: row.fileId,
          patientId: row.patientId,
          appointmentId: row.appointmentId ?? null,
          fileKey: row.fileKey,
          fileName: row.fileName,
          mimeType: row.mimeType,
          checksumSha256: row.fileChecksum,
          fileSizeBytes: row.fileSizeBytes,
          objectVersionId: row.fileVersionId ?? null,
        } as Parameters<typeof fileShareHash>[0],
        String(row.title),
      );
      if (hash !== row.contentHash)
        fail("pinned document hash does not match.");
    } else fail("has an unsupported publication kind.");
  }
  return errors;
}
