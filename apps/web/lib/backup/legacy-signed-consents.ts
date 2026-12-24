import { and, eq, isNull, sql } from "drizzle-orm";
import { consentRequests, files, practices } from "@openpims/db";
import type { Database } from "@openpims/db/client";
import { errorReason } from "@/lib/db/error-reason";
import { rowsFromExecute } from "@/lib/db/execute-rows";
import { checksumSha256Hex } from "@/lib/file-replication";
import { readPrimaryObject, type ObjectReadResult } from "@/lib/s3";
import { withSystem } from "@/lib/tenant-db";
import { UPLOAD_FILE_MAX_BYTES } from "@/lib/upload-limits";
import { uploadBytesMatchMimeType } from "@/lib/upload-security";

/** The backup needs the rest of the run. Anything left waits for the next one. */
const FORMS_PER_RUN = 25;
const STOP_STARTING_AFTER_MS = 30_000;
/** Signing saved the PDF within seconds. The rest allows for clocks that differ. */
const SAVED_AT_SIGNING_MS = 10 * 60_000;

type StoredPdf = Extract<ObjectReadResult, { status: "available" }>;

export interface LegacySignedConsentResult {
  recorded: number;
  /** Forms left exactly as they were, and why. */
  stopped: Array<{ practiceId: string; reason: string }>;
}

/** Why a stored file can't be trusted as the PDF from the signing, if it can't. */
export function storedPdfProblem(
  form: { signedAt: Date | null; fileSizeBytes: number | null },
  stored: StoredPdf,
): string | null {
  if (!form.signedAt) return "the form has no signing time";
  if (!uploadBytesMatchMimeType("application/pdf", stored.body)) {
    return "the stored file is not a PDF";
  }
  if (stored.body.byteLength !== form.fileSizeBytes) {
    return "the stored PDF is not the size saved at signing";
  }
  if (!stored.lastModified) return "storage gave no date for the PDF";
  if (
    Math.abs(stored.lastModified.getTime() - form.signedAt.getTime()) >
    SAVED_AT_SIGNING_MS
  ) {
    return "storage saved the PDF at another time than the signing";
  }
  // The first e-sign version printed this line under every signature, to the
  // second. It ties the PDF to this signature, not only to a file of this size.
  if (
    !Buffer.from(stored.body).includes(
      `(Signed ${form.signedAt.toUTCString()})`,
    )
  ) {
    return "the stored PDF does not show this form's signing time";
  }
  return null;
}

/**
 * The first e-sign version saved the signed PDF but not its fingerprint. A
 * restore refuses the whole backup of a clinic with such a form, and the
 * clinic's own export stops too. This completes the record from the stored PDF,
 * and only when that is still the PDF from the signing.
 *
 * The wording, signer, dates and PDF never change. The database fills in empty
 * fields only, once, and adds a note to the clinic's audit log. See
 * `record_legacy_signed_consent_file` in migration 0127.
 */
export async function recordLegacySignedConsents(
  db: Database,
): Promise<LegacySignedConsentResult> {
  const stopStartingAt = Date.now() + STOP_STARTING_AFTER_MS;
  const forms = await withSystem(db, (tx) =>
    tx
      .select({
        id: consentRequests.id,
        practiceId: consentRequests.practiceId,
        signedAt: consentRequests.signedAt,
        fileId: files.id,
        fileKey: files.fileKey,
        fileSizeBytes: files.fileSizeBytes,
      })
      .from(consentRequests)
      .innerJoin(
        practices,
        and(
          eq(practices.id, consentRequests.practiceId),
          eq(practices.recoveryHold, false),
          isNull(practices.deletedAt),
        ),
      )
      .innerJoin(
        files,
        and(
          eq(files.id, consentRequests.fileId),
          eq(files.practiceId, consentRequests.practiceId),
        ),
      )
      .where(
        and(
          eq(consentRequests.status, "signed"),
          isNull(consentRequests.signedFileKey),
          isNull(consentRequests.signerAttestationVersion),
          isNull(consentRequests.deletedAt),
        ),
      )
      // Any order would do, but a fixed one would let forms that can't be
      // completed keep the others waiting forever.
      .orderBy(sql`random()`)
      .limit(FORMS_PER_RUN),
  );

  const recordForm = async (
    form: (typeof forms)[number],
  ): Promise<string | null> => {
    const stored = await readPrimaryObject(form.fileKey, {
      maxBytes: UPLOAD_FILE_MAX_BYTES,
    });
    if (stored.status === "missing") return "the PDF is not in storage";
    if (stored.status === "failed") return "storage could not return the PDF";
    const problem = storedPdfProblem(form, stored);
    if (problem) return problem;

    const recorded = await withSystem(db, async (tx) => {
      const rows = await tx.execute(sql`
        select public.record_legacy_signed_consent_file(
          ${form.practiceId}::uuid,
          ${form.id}::uuid,
          ${form.fileId}::uuid,
          ${form.fileKey}::text,
          ${form.fileSizeBytes}::integer,
          ${checksumSha256Hex(stored.body)}::text,
          ${stored.lastModified?.toISOString() ?? null}::timestamptz,
          ${stored.etag ?? null}::text,
          ${stored.versionId ?? null}::text
        ) as recorded
      `);
      return (
        rowsFromExecute<{ recorded: boolean }>(rows)[0]?.recorded === true
      );
    });
    return recorded ? null : "the form and its file record do not match";
  };

  const result: LegacySignedConsentResult = { recorded: 0, stopped: [] };
  for (const form of forms) {
    if (Date.now() >= stopStartingAt) break;
    const reason = await recordForm(form).catch(errorReason);
    if (reason === null) result.recorded++;
    else result.stopped.push({ practiceId: form.practiceId, reason });
  }

  if (forms.length > 0) {
    // Counts and reasons only, so the result can be read from the logs.
    console.info(
      "[legacy-signed-consents]",
      JSON.stringify({
        found: forms.length,
        recorded: result.recorded,
        stopped: result.stopped.map(({ reason }) => reason),
      }),
    );
  }
  return result;
}
