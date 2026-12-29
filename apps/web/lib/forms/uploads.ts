import { reservePreview } from "@/lib/billing/preview-reservations";
import { randomUUID } from "node:crypto";
import { and, eq, inArray, isNull, lt } from "drizzle-orm";
import { formUploads } from "@openpims/db";
import type { Database } from "@openpims/db/client";
import { checksumSha256Hex } from "@/lib/file-replication";
import {
  finalizeManagedUploadManifest,
  putAndVerifyManagedUpload,
  queueManagedUploadReplication,
  reserveManagedUpload,
} from "@/lib/managed-file-upload";
import { deleteFile, readPrimaryObject, uploadFile } from "@/lib/s3";
import { uploadBytesMatchMimeType } from "@/lib/upload-security";
import { FORM_UPLOAD_MAX_BYTES, FORM_UPLOAD_MIME_TYPES } from "./schema";
import type { FormUploadInfo } from "./answers";

/*
 * Files attached to forms. An owner's upload, or a staff member's scan of a
 * paper form, is kept in private storage at `<practice>/form-uploads/<id>`
 * and tracked in form_uploads. Nobody sees it until a submission claims it.
 * When staff file that submission it becomes a document on the patient's
 * chart through the same managed upload path as any other document, with the
 * filing staff member as its uploader.
 */

export class FormUploadRejected extends Error {}

export interface StagedFormUpload extends FormUploadInfo {
  id: string;
}

export function formUploadStorageKey(practiceId: string, id: string): string {
  return `${practiceId}/form-uploads/${id}`;
}

/** Check a file before it is stored. Throws FormUploadRejected with a message for the person. */
export function checkFormUpload(file: { name: string; mimeType: string; bytes: Uint8Array }): void {
  if (!file.name.trim() || file.name.length > 255) throw new FormUploadRejected("Rename the file and try again.");
  if (!(FORM_UPLOAD_MIME_TYPES as readonly string[]).includes(file.mimeType))
    throw new FormUploadRejected("Attach a PDF, JPG, PNG or WebP file.");
  if (!file.bytes.byteLength) throw new FormUploadRejected("That file is empty.");
  if (file.bytes.byteLength > FORM_UPLOAD_MAX_BYTES)
    throw new FormUploadRejected("Files can be up to 4 MB. Try a smaller photo or a shorter PDF.");
  if (!uploadBytesMatchMimeType(file.mimeType, file.bytes))
    throw new FormUploadRejected("That file isn't the type its name says. Try another file.");
}

/** Store a checked file and record it, unclaimed. */
export async function stageFormUpload(
  db: Database,
  input: {
    practiceId: string;
    formId: string;
    source: "owner" | "paper";
    createdBy?: string | null;
    file: { name: string; mimeType: string; bytes: Buffer };
  },
): Promise<StagedFormUpload> {
  checkFormUpload(input.file);
  const id = randomUUID();
  const storageKey = formUploadStorageKey(input.practiceId, id);
  await reservePreview(db, input.practiceId, "uploadBytes", input.file.bytes.length, `form:${id}`);
  await uploadFile(storageKey, input.file.bytes, input.file.mimeType);
  await db.insert(formUploads).values({
    id,
    practiceId: input.practiceId,
    formId: input.formId,
    source: input.source,
    storageKey,
    fileName: input.file.name.trim(),
    mimeType: input.file.mimeType,
    bytes: input.file.bytes.byteLength,
    sha256: checksumSha256Hex(input.file.bytes),
    createdBy: input.createdBy ?? null,
  });
  return { id, name: input.file.name.trim(), mimeType: input.file.mimeType, bytes: input.file.bytes.byteLength };
}

/** Uploads older than this can no longer be attached to a new submission. */
export const FORM_UPLOAD_CLAIM_WINDOW_MS = 24 * 60 * 60 * 1000;

/**
 * Lock the uploads an answer set attaches and check each can be attached:
 * it belongs to this form, is recent, and is unclaimed (or already claimed by
 * `submissionId`, on a retry). Returns what each one is called, or null when
 * any is not usable. Nothing is written.
 */
export async function lockClaimableUploads(
  db: Pick<Database, "select">,
  input: { practiceId: string; formId: string; ids: string[]; submissionId?: string; now?: Date },
): Promise<Map<string, FormUploadInfo> | null> {
  if (!input.ids.length) return new Map();
  const rows = await db
    .select()
    .from(formUploads)
    .where(
      and(
        eq(formUploads.practiceId, input.practiceId),
        eq(formUploads.formId, input.formId),
        inArray(formUploads.id, input.ids),
        isNull(formUploads.deletedAt),
      ),
    )
    .for("update");
  const oldest = (input.now ?? new Date()).getTime() - FORM_UPLOAD_CLAIM_WINDOW_MS;
  const usable = rows.filter(
    (row) =>
      (row.submissionId === null && row.createdAt.getTime() >= oldest) ||
      (input.submissionId !== undefined && row.submissionId === input.submissionId),
  );
  if (usable.length !== new Set(input.ids).size) return null;
  return new Map(usable.map((row) => [row.id, { name: row.fileName, mimeType: row.mimeType, bytes: row.bytes }]));
}

/** Attach locked, checked uploads to their submission. */
export async function attachFormUploads(
  db: Pick<Database, "update">,
  input: { practiceId: string; submissionId: string; ids: string[] },
): Promise<void> {
  if (!input.ids.length) return;
  await db
    .update(formUploads)
    .set({ submissionId: input.submissionId })
    .where(
      and(
        eq(formUploads.practiceId, input.practiceId),
        inArray(formUploads.id, input.ids),
        isNull(formUploads.submissionId),
      ),
    );
}

/** The stored bytes of an upload, or null when storage can't return them. */
export async function readFormUpload(storageKey: string): Promise<Uint8Array | null> {
  const result = await readPrimaryObject(storageKey, { maxBytes: FORM_UPLOAD_MAX_BYTES });
  return result.status === "available" ? result.body : null;
}

/**
 * Copy a submission's uploads into patient documents. `patientFor` names the
 * patient each upload belongs on; uploads with no patient stay on the
 * submission. Returns replication work to start after the transaction commits.
 */
export async function promoteFormUploads(
  tx: Database,
  input: {
    practiceId: string;
    submissionId: string;
    uploadedBy: string;
    patientFor: (uploadId: string) => string | null;
  },
): Promise<(() => Promise<boolean>)[]> {
  const rows = await tx
    .select()
    .from(formUploads)
    .where(
      and(
        eq(formUploads.practiceId, input.practiceId),
        eq(formUploads.submissionId, input.submissionId),
        isNull(formUploads.fileId),
        isNull(formUploads.deletedAt),
      ),
    );
  const replications: (() => Promise<boolean>)[] = [];
  for (const row of rows) {
    const patientId = input.patientFor(row.id);
    if (!patientId) continue;
    const bytes = await readFormUpload(row.storageKey);
    if (!bytes || checksumSha256Hex(bytes) !== row.sha256)
      throw new FormUploadRejected(`“${row.fileName}” couldn't be read from storage. Try filing again.`);
    const reservation = await reserveManagedUpload(tx, {
      practiceId: input.practiceId,
      uploadedBy: input.uploadedBy,
      // The upload's own id: filing again reuses the same document.
      idempotencyKey: row.id,
      fileName: row.fileName,
      mimeType: row.mimeType,
      fileSizeBytes: row.bytes,
      checksumSha256: row.sha256,
      category: "documents",
      source: row.source === "paper" ? "paper_form" : "owner_form",
      entityType: "patient",
      entityId: patientId,
      patientId,
    });
    if (reservation.storageStatus !== "available") {
      const write = await putAndVerifyManagedUpload({ reservation, body: Buffer.from(bytes) });
      if (write.status !== "verified")
        throw new FormUploadRejected(`“${row.fileName}” couldn't be saved to the chart. Try filing again.`);
      if (!(await finalizeManagedUploadManifest(tx, reservation, write.evidence)))
        throw new Error("Form upload reservation changed before it was finalized");
      replications.push(() => queueManagedUploadReplication(reservation, write.evidence));
    }
    await tx
      .update(formUploads)
      .set({ fileId: reservation.id })
      .where(and(eq(formUploads.id, row.id), eq(formUploads.practiceId, input.practiceId)));
  }
  return replications;
}

/** How long an upload no submission claimed is kept before it is deleted. */
export const FORM_UPLOAD_ABANDONED_AFTER_MS = 2 * 24 * 60 * 60 * 1000;

const PURGE_BATCH = 500;
const PURGE_AT_ONCE = 25;

/**
 * Delete a batch of files attached to forms that were never sent (an owner who
 * left the page, a paper scan nobody saved), from storage and then from the
 * database. Run in a system scope by the daily cleanup job, which asks again
 * while there are `more`.
 */
export async function purgeAbandonedFormUploads(
  db: Pick<Database, "select" | "delete">,
  options: { now?: Date } = {},
): Promise<{ deleted: number; more: boolean }> {
  const cutoff = new Date((options.now ?? new Date()).getTime() - FORM_UPLOAD_ABANDONED_AFTER_MS);
  const rows = await db
    .select({ id: formUploads.id, storageKey: formUploads.storageKey })
    .from(formUploads)
    .where(and(isNull(formUploads.submissionId), lt(formUploads.createdAt, cutoff)))
    .orderBy(formUploads.createdAt)
    .limit(PURGE_BATCH);
  const deleted: string[] = [];
  for (let start = 0; start < rows.length; start += PURGE_AT_ONCE) {
    await Promise.all(
      rows.slice(start, start + PURGE_AT_ONCE).map(async (row) => {
        try {
          await deleteFile(row.storageKey);
          deleted.push(row.id);
        } catch {
          // Storage unavailable: keep the row so the next run tries again.
        }
      }),
    );
  }
  if (deleted.length)
    await db.delete(formUploads).where(and(inArray(formUploads.id, deleted), isNull(formUploads.submissionId)));
  return { deleted: deleted.length, more: rows.length === PURGE_BATCH && deleted.length > 0 };
}
