import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { sql } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";
import * as schema from "../../../../packages/db/schema/index";
import { exportPracticeData, restorePracticeData } from "@/lib/backup/export";
import { buildConsentPdfV1 } from "@/lib/consult/consent-pdf";
import { withSystem, withTenantReadOnlySnapshot } from "@/lib/tenant-db";
import {
  disposableClinic,
  type DisposableClinic,
} from "./helpers/disposable-clinic";
import { runGoldenClinic } from "./helpers/golden-clinic";

type StoredObject = { body: Uint8Array; lastModified: Date };

const mocks = vi.hoisted(() => ({
  storage: new Map<string, StoredObject>(),
  alertOps: vi.fn(async (_subject: string, _detail: string) => undefined),
}));

vi.mock("@/lib/webhook-dispatcher", () => ({ dispatchWebhookEvent: vi.fn() }));
vi.mock("@/lib/cron-auth", () => ({ cronAuthError: () => null }));
vi.mock("@/lib/cron-heartbeat", () => ({ reportCronHeartbeat: vi.fn() }));
vi.mock("@/lib/alerts", () => ({ alertOps: mocks.alertOps }));
vi.mock("@/lib/s3", async (original) => ({
  ...(await original<typeof import("@/lib/s3")>()),
  replicaStorageRolloutEnabled: () => false,
  readPrimaryObject: async (key: string) => {
    const stored = mocks.storage.get(key);
    return stored
      ? { status: "available", ...stored, etag: '"etag"', versionId: "v1" }
      : { status: "missing" };
  },
  uploadManagedFile: async (key: string, body: Buffer) => {
    mocks.storage.set(key, { body, lastModified: new Date() });
    return { url: key, etag: '"etag"', versionId: "v1" };
  },
}));

const SIGNATURE =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
const SIGNED_AT = new Date("2026-07-20T15:04:05.678Z");

/** The owner's SQL straight from the runbook, so the written steps are tested. */
function runbookSql(heading: string, values: Record<string, string>): string {
  const runbook = readFileSync(
    resolve(process.cwd(), "../../docs/backup-restore-runbook.md"),
    "utf8",
  );
  const steps = runbook.split(heading)[1]!.split("```sql")[1]!.split("```")[0]!;
  return Object.entries(values).reduce(
    (text, [placeholder, value]) => text.replaceAll(placeholder, value),
    steps,
  );
}

type Row = Record<string, unknown>;
const changedColumns = (before: Row, after: Row) =>
  Object.keys(after)
    .filter((key) => JSON.stringify(before[key]) !== JSON.stringify(after[key]))
    .sort();

const integration =
  process.env.LEGACY_SIGNED_CONSENT_DB_INTEGRATION === "1"
    ? describe
    : describe.skip;

integration("signed forms from the first e-sign version", () => {
  beforeEach(() => {
    mocks.storage.clear();
    mocks.alertOps.mockClear();
  });

  it("completes the record during the nightly backup, so the clinic can be restored", async () => {
    const source = await disposableClinic();
    const originalUrl = process.env.DATABASE_URL;
    let target: DisposableClinic | undefined;
    try {
      process.env.DATABASE_URL = source.appUrl;
      const { GET: runNightlyBackup } = await import(
        "@/app/api/cron/backup/route"
      );
      const clinic = await runGoldenClinic(source);
      const practiceId = clinic.practice.id;
      const formId = randomUUID();
      const pdf = buildConsentPdfV1({
        documentId: formId,
        practiceId,
        patientId: clinic.patient.id,
        title: "Synthetic surgery consent",
        bodyText: "Synthetic consent wording.",
        signerName: "Synthetic Owner",
        signedAtIso: SIGNED_AT.toISOString(),
        signaturePngDataUrl: SIGNATURE,
      });
      const fileName = `signed-consent-${randomUUID().slice(0, 8)}.pdf`;
      const fileKey = `${practiceId}/consents/${randomUUID()}-${fileName}`;
      const original: StoredObject = {
        body: pdf,
        lastModified: new Date("2026-07-20T15:04:06.000Z"),
      };

      // What the first e-sign version saved. Today's guards would refuse it.
      await source.owner.unsafe("set session_replication_role = replica");
      const [file] = await source.ownerDb
        .insert(schema.files)
        .values({
          practiceId,
          uploadedBy: clinic.doctor.id,
          fileName,
          fileKey,
          fileUrl: `/api/files/${fileKey}`,
          mimeType: "application/pdf",
          fileSizeBytes: pdf.byteLength,
          category: "consents",
          entityType: "patient",
          entityId: clinic.patient.id,
          patientId: clinic.patient.id,
        })
        .returning({ id: schema.files.id });
      const fileId = file!.id;
      await source.ownerDb.insert(schema.consentRequests).values({
        id: formId,
        practiceId,
        patientId: clinic.patient.id,
        createdBy: clinic.doctor.id,
        token: "a".repeat(64),
        expiresAt: new Date("2026-07-21T15:00:00.000Z"),
        title: "Synthetic surgery consent",
        bodyText: "Synthetic consent wording.",
        status: "signed",
        signerName: "Synthetic Owner",
        signedAt: SIGNED_AT,
        fileId,
      });
      await source.owner.unsafe("set session_replication_role = default");

      const readRows = async () => {
        const [form] =
          await source.owner`select * from consent_requests where id = ${formId}`;
        const [record] =
          await source.owner`select * from files where id = ${fileId}`;
        return { form: form as Row, file: record as Row };
      };
      const readNotes = () => source.owner<{ changes: Row; user_id: null }[]>`
        select changes, user_id from audit_log
        where entity_id = ${formId} and action = 'record_signed_file'`;
      const nightly = async () => {
        mocks.alertOps.mockClear();
        const response = await runNightlyBackup(
          new Request("https://clinic.example.test/api/cron/backup"),
        );
        return (await response.json()) as Record<string, number>;
      };
      const clinicExport = () =>
        withTenantReadOnlySnapshot(source.db, practiceId, (tx) =>
          exportPracticeData(tx, practiceId, new Date().toISOString()),
        );
      const before = await readRows();

      // Nothing changes unless storage still has the PDF from the signing.
      const reprinted = Buffer.from(
        pdf.toString("latin1").replace("15:04:05 GMT", "15:04:06 GMT"),
        "latin1",
      );
      const untrusted: Array<[string, StoredObject | undefined]> = [
        ["the PDF is not in storage", undefined],
        [
          "storage saved the PDF at another time than the signing",
          { body: pdf, lastModified: new Date("2026-07-21T15:04:06.000Z") },
        ],
        [
          "the stored PDF is not the size saved at signing",
          { ...original, body: Buffer.concat([pdf, Buffer.from("\n")]) },
        ],
        [
          "the stored PDF does not show this form's signing time",
          { ...original, body: reprinted },
        ],
      ];
      for (const [reason, stored] of untrusted) {
        if (stored) mocks.storage.set(fileKey, stored);
        await expect(nightly()).resolves.toMatchObject({
          failed: 0,
          needsRepair: 1,
          legacyFormsRecorded: 0,
        });
        expect(mocks.alertOps).toHaveBeenCalledWith(
          "Practice backup needs repair",
          expect.stringContaining(`automatic repair stopped: ${reason}`),
        );
        expect(await readRows()).toEqual(before);
      }
      await expect(clinicExport()).rejects.toThrow("failed restore validation");
      expect(await readNotes()).toHaveLength(0);

      // The same backup run that completes the record saves a clean copy.
      mocks.storage.set(fileKey, original);
      await expect(nightly()).resolves.toMatchObject({
        failed: 0,
        needsRepair: 0,
        legacyFormsRecorded: 1,
      });
      expect(mocks.alertOps).not.toHaveBeenCalled();
      const after = await readRows();
      expect(changedColumns(before.form, after.form)).toEqual([
        "signed_file_checksum_sha256",
        "signed_file_key",
        "signed_file_object_etag",
        "signed_file_object_version_id",
        "signed_file_size_bytes",
      ]);
      expect(changedColumns(before.file, after.file)).toEqual([
        "checksum_sha256",
        "idempotency_key",
        "object_etag",
        "object_version_id",
        "source",
        "storage_status",
        "storage_verified_at",
      ]);
      const checksum = createHash("sha256").update(pdf).digest("hex");
      expect(after.form).toMatchObject({
        signed_file_key: fileKey,
        signed_file_checksum_sha256: checksum,
        signed_file_size_bytes: pdf.byteLength,
      });
      expect(mocks.storage.get(fileKey)).toEqual(original);
      const notes = await readNotes();
      expect(notes).toHaveLength(1);
      expect(notes[0]).toMatchObject({
        user_id: null,
        changes: { actorType: "system", fileId, checksumSha256: checksum },
      });
      await expect(clinicExport()).resolves.toMatchObject({ practiceId });

      // The form is as protected as any other signed form afterwards.
      await expect(
        withSystem(source.db, (tx) =>
          tx.execute(
            sql`update consent_requests set signer_name = 'Someone else' where id = ${formId}`,
          ),
        ),
      ).rejects.toMatchObject({
        cause: { message: "Signed consent evidence is terminal" },
      });

      // The next night finds nothing left to do.
      await expect(nightly()).resolves.toMatchObject({
        needsRepair: 0,
        legacyFormsRecorded: 0,
      });
      expect(await readRows()).toEqual(after);
      expect(await readNotes()).toHaveLength(1);

      // That saved backup restores the form into an empty database.
      const [savedBackup] = [...mocks.storage]
        .filter(([key]) => key.startsWith(`backups/${practiceId}/`))
        .map(([, stored]) => JSON.parse(Buffer.from(stored.body).toString()));
      process.env.DATABASE_URL = originalUrl;
      target = await disposableClinic();
      await target.ownerDb.insert(schema.practices).values({
        id: practiceId,
        name: "Synthetic restored clinic",
        recoveryHold: true,
        recoveryHoldReason: "Synthetic recovery drill",
        recoveryHoldSetAt: new Date(),
      });
      await restorePracticeData(target.ownerDb, practiceId, savedBackup, {
        allowOwnerLegalEvidenceRestore: true,
      });
      const [restored] =
        await target.owner`select * from consent_requests where id = ${formId}`;
      for (const column of [
        "patient_id",
        "title",
        "body_text",
        "signer_name",
        "signed_at",
        "file_id",
        "signed_file_key",
        "signed_file_checksum_sha256",
        "signed_file_size_bytes",
      ]) {
        expect(restored![column]).toEqual(after.form[column]);
      }

      // The owner can undo it exactly, and a later backup can complete it again.
      process.env.DATABASE_URL = source.appUrl;
      const undo = runbookSql("**To undo a completed record**", {
        PRACTICE_ID: practiceId,
        CONSENT_REQUEST_ID: formId,
        FILE_ID: fileId,
      });
      await source.owner.unsafe(undo);
      expect(await readRows()).toEqual(before);
      const [guard] = await source.owner`
        select tgenabled from pg_trigger
        where tgname = 'consent_requests_signed_file_binding_guard'`;
      expect(guard!.tgenabled).toBe("O");
      await expect(nightly()).resolves.toMatchObject({
        needsRepair: 0,
        legacyFormsRecorded: 1,
      });

      // After a move to new storage, the owner compares the PDF and does it.
      await source.owner.unsafe(undo);
      const movedAt = new Date("2026-12-01T00:00:00.000Z");
      mocks.storage.set(fileKey, { ...original, lastModified: movedAt });
      await expect(nightly()).resolves.toMatchObject({ needsRepair: 1 });
      await source.owner.unsafe(
        runbookSql("**If it stops because storage saved the PDF", {
          PRACTICE_ID: practiceId,
          CONSENT_REQUEST_ID: formId,
          FILE_ID: fileId,
          FILE_KEY: fileKey,
          SIZE_IN_BYTES: String(pdf.byteLength),
          SHA256: checksum,
          DATE_STORAGE_SHOWS: movedAt.toISOString(),
        }),
      );
      await expect(nightly()).resolves.toMatchObject({ needsRepair: 0 });
    } finally {
      process.env.DATABASE_URL = originalUrl;
      const cached = globalThis.__openpimsDb;
      if (cached) {
        await cached.client.end({ timeout: 5 });
        globalThis.__openpimsDb = undefined;
      }
      await target?.close();
      await source.close();
    }
  }, 360_000);
});
