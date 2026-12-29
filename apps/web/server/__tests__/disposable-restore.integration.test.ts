import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { eq } from "drizzle-orm";
import { describe, expect, it, vi } from "vitest";
import * as schema from "../../../../packages/db/schema/index";
import {
  restorePracticeData,
  exportPracticeData,
  PRACTICE_EXPORT_SECRET_REPLACEMENTS,
  readPracticeExport,
} from "@/lib/backup/export";
import { withTenant, withTenantReadOnlySnapshot } from "@/lib/tenant-db";
import {
  disposableClinic,
  type DisposableClinic,
} from "./helpers/disposable-clinic";
import { runGoldenClinic } from "./helpers/golden-clinic";

vi.mock("@/lib/webhook-dispatcher", () => ({ dispatchWebhookEvent: vi.fn() }));

const integration =
  process.env.DISPOSABLE_RESTORE_DB_INTEGRATION === "1"
    ? describe
    : describe.skip;
/** Runs the owner's recovery commands exactly as the runbook has them. */
function runRecoveryCommands(
  backup: object,
  clinic: { id: string; ownerUrl: string },
): Record<string, unknown>[] {
  const root = resolve(process.cwd(), "../..");
  const commands = readFileSync(
    join(root, "docs/backup-restore-runbook.md"),
    "utf8",
  )
    .split("```sh")
    .map((part) => part.split("```")[0]!)
    .find((block) => block.includes("backup:recover-practice"))!;
  const folder = mkdtempSync(join(tmpdir(), "openvpm-recovery-"));
  try {
    const file = join(folder, "backup.json");
    writeFileSync(file, JSON.stringify(backup));
    const output = execFileSync(
      "sh",
      [
        "-ec",
        commands
          .replaceAll("<owner connection>", clinic.ownerUrl)
          .replaceAll("PRACTICE_UUID", clinic.id)
          .replaceAll("/verified/backup.json", file),
      ],
      { cwd: root, encoding: "utf8", timeout: 90_000 },
    );
    return output
      .split("\n")
      .filter((line) => line.startsWith("{"))
      .map((line) => JSON.parse(line));
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

integration("Disposable restore drill", () => {
  it("restores a completed synthetic clinic, rolls back a failed restore and retains the recovery hold", async () => {
    const source = await disposableClinic();
    const originalUrl = process.env.DATABASE_URL;
    let target: DisposableClinic | undefined;
    try {
      process.env.DATABASE_URL = source.appUrl;
      const scenario = await runGoldenClinic(source);
      // A corrected note and a note with an addendum are each restored through
      // their own database function.
      const { recordsRouter } = await import("../routers/records");
      const records = recordsRouter.createCaller(scenario.context());
      const corrected = await records.replaceSoapNote({
        patientId: scenario.patient.id,
        sourceNoteId: scenario.soap.id,
        operationId: randomUUID(),
        reason: "Synthetic correction of the wrong finding",
        subjective: "Synthetic corrected history",
        objective: "Synthetic corrected exam",
        assessment: "Synthetic corrected assessment",
        plan: "Synthetic corrected plan",
      });
      await records.addSoapNoteAddendum({
        patientId: scenario.patient.id,
        noteId: corrected.id,
        operationId: randomUUID(),
        content: "Synthetic addendum",
      });
      const exported = await withTenantReadOnlySnapshot(
        source.db,
        scenario.practice.id,
        (tx) =>
          exportPracticeData(
            tx,
            scenario.practice.id,
            new Date().toISOString(),
          ),
      );
      expect(exported.soapNoteReplacements).toHaveLength(1);
      expect(exported.soapNoteAddenda).toHaveLength(1);
      // Exercise the JSON download/upload boundary, including timestamp coercion.
      const backup = JSON.parse(JSON.stringify(exported));
      // Older backups have no visibility marker; those notes must stay private.
      for (const note of backup.clinicalNotes) {
        if (note.id === scenario.internalNote.id) delete note.isChartNote;
      }
      process.env.DATABASE_URL = originalUrl;
      target = await disposableClinic();

      // The owner's command creates the clinic and brings everything back.
      const sourceClinic = scenario.practice.id;
      expect(
        runRecoveryCommands(backup, {
          id: sourceClinic,
          ownerUrl: target.ownerUrl,
        }),
      ).toEqual([
        expect.objectContaining({ status: "verified", dryRun: true }),
        expect.objectContaining({
          status: "restored",
          shell: "created",
          recoveryHold: "held",
        }),
      ]);
      const recovered = await withTenantReadOnlySnapshot(
        target.db,
        sourceClinic,
        (tx) => exportPracticeData(tx, sourceClinic, new Date().toISOString()),
      );
      for (const section of [
        "soapNotes",
        "soapNoteReplacements",
        "soapNoteAddenda",
        "invoiceItems",
        "payments",
      ] as const) {
        expect(recovered[section].length, section).toBe(
          exported[section].length,
        );
      }
      await target.owner.unsafe("truncate practices, audit_log cascade");

      const practiceId = randomUUID();
      const [destination, unrelated] = await target.ownerDb
        .insert(schema.practices)
        .values([
          { id: practiceId, name: "Synthetic restored clinic" },
          { name: "Unrelated synthetic target clinic" },
        ])
        .returning();
      const restore = () =>
        withTenant(target!.db, practiceId, (tx) =>
          restorePracticeData(tx, practiceId, backup, {
            recoveryHoldDb: target!.db,
          }),
        );
      const invalid = structuredClone(backup);
      invalid.patients[0].clientId = randomUUID();
      await expect(
        withTenant(target.db, practiceId, (tx) =>
          restorePracticeData(tx, practiceId, invalid, {
            recoveryHoldDb: target!.db,
          }),
        ),
      ).rejects.toThrow("invalid restore data");
      expect(
        (
          await target.ownerDb
            .select()
            .from(schema.practices)
            .where(eq(schema.practices.id, practiceId))
        )[0]?.recoveryHold,
      ).toBe(false);
      // Fail after earlier sections have actually inserted, inside the real transaction.
      await target.owner.unsafe(`
        create function fail_synthetic_restore() returns trigger language plpgsql as $$
        begin raise exception 'synthetic restore failure'; end $$;
        create trigger fail_synthetic_restore before insert on clinical_notes
          for each row execute function fail_synthetic_restore();
      `);
      await expect(restore()).rejects.toThrow();
      for (const table of [
        schema.clients,
        schema.patients,
        schema.invoices,
        schema.soapNotes,
      ]) {
        expect(await target.ownerDb.select().from(table)).toEqual([]);
      }
      const [held] = await target.ownerDb
        .select()
        .from(schema.practices)
        .where(eq(schema.practices.id, practiceId));
      expect(held).toMatchObject({
        recoveryHold: true,
        recoveryHoldReleasedAt: null,
      });
      expect(held?.recoveryHoldSetAt).toBeInstanceOf(Date);
      await target.owner.unsafe(
        "drop trigger fail_synthetic_restore on clinical_notes",
      );
      const result = await restore();
      expect(result.restored.patients).toBe(1);
      expect(result.restored.payments).toBe(1);
      expect(result.restored.visitCloseouts).toBe(1);
      const restored = await withTenantReadOnlySnapshot(
        target.db,
        practiceId,
        (tx) => exportPracticeData(tx, practiceId, new Date().toISOString()),
      );
      for (const section of [
        "clients",
        "patients",
        "appointments",
        "soapNotes",
        "soapNoteReplacements",
        "soapNoteAddenda",
        "vitalSigns",
        "procedures",
        "invoices",
        "invoiceItems",
        "payments",
        "clinicalNotes",
        "visitCloseouts",
      ] as const) {
        expect(restored[section].length, section).toBe(
          exported[section].length,
        );
      }
      // Everything but the owning practice comes back exactly as it was saved.
      for (const section of ["soapNoteReplacements", "soapNoteAddenda"] as const) {
        expect(restored[section], section).toEqual(
          exported[section].map((row) => ({ ...(row as object), practiceId })),
        );
      }
      const restoredNotes = restored.soapNotes as { id: string }[];
      expect(
        restoredNotes.find((note) => note.id === scenario.soap.id),
      ).toMatchObject({
        id: scenario.soap.id,
        subjective: scenario.soap.subjective,
        status: "finalized",
        authorId: scenario.doctor.id,
        practiceId,
      });
      expect(restored.clinicalNotes).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            id: scenario.internalNote.id,
            content: scenario.internalNote.content,
            authorId: scenario.doctor.id,
            practiceId,
            isChartNote: false,
          }),
          expect.objectContaining({
            id: scenario.chartNote.id,
            content: scenario.chartNote.content,
            authorId: scenario.doctor.id,
            practiceId,
            isChartNote: true,
          }),
        ]),
      );
      const { patientNotesRouter } = await import("../routers/patient-notes");
      const restoredContext = scenario.context();
      restoredContext.db = target.db;
      restoredContext.session!.user.practiceId = practiceId;
      restoredContext.session!.user.recoveryHold = true;
      const visible = await patientNotesRouter
        .createCaller(restoredContext)
        .list({ patientId: scenario.patient.id });
      expect(visible.items.map((note) => note.id)).toEqual([
        scenario.chartNote.id,
      ]);
      expect(restored.payments[0]).toMatchObject({
        invoiceId: scenario.invoice.id,
        amount: "19.44",
      });
      expect(restored.visitCloseouts[0]).toMatchObject({
        status: "completed",
        invoiceId: scenario.invoice.id,
        dischargeInstructions:
          scenario.completed.closeout.dischargeInstructions,
      });
      // Inspect stored values directly: a second export would sanitize them again
      // and could conceal an unsafe restore of credentials or portal access.
      expect(
        (await target.ownerDb.select().from(schema.users))[0],
      ).toMatchObject({
        passwordHash: PRACTICE_EXPORT_SECRET_REPLACEMENTS.passwordHash,
        emailVerifiedAt: null,
      });
      expect(
        (await target.ownerDb.select().from(schema.clients))[0],
      ).toMatchObject({ accessToken: null });
      expect(
        (await target.ownerDb.select().from(schema.webhooks))[0],
      ).toMatchObject({
        active: false,
        secret: PRACTICE_EXPORT_SECRET_REPLACEMENTS.webhookSecret,
      });
      expect(
        (await target.ownerDb.select().from(schema.apiKeys))[0],
      ).toMatchObject({
        keyPrefix: "disabled",
        keyHash: PRACTICE_EXPORT_SECRET_REPLACEMENTS.apiKeyHash,
      });
      expect(restored.practice.appointmentRemindersEnabled).toBe(false);
      expect(
        (
          await target.ownerDb
            .select()
            .from(schema.practices)
            .where(eq(schema.practices.id, destination!.id))
        )[0]?.recoveryHold,
      ).toBe(true);
      expect(
        (
          await target.ownerDb
            .select()
            .from(schema.practices)
            .where(eq(schema.practices.id, unrelated!.id))
        )[0]?.recoveryHold,
      ).toBe(false);
      expect(
        await withTenant(target.db, unrelated!.id, (tx) =>
          tx.select().from(schema.patients),
        ),
      ).toEqual([]);
      expect(await target.db.select().from(schema.patients)).toEqual([]);

      // An old signed form whose PDF was never recorded breaks a restore rule.
      // The nightly backup still gets the clinic's data and the reason, while
      // the on-demand export and a restore both keep refusing it.
      const sourceId = scenario.practice.id;
      const oldFormId = randomUUID();
      const fileKey = `${sourceId}/consents/synthetic-old-form.pdf`;
      await source.owner.unsafe("set session_replication_role = replica");
      const [oldFile] = await source.ownerDb
        .insert(schema.files)
        .values({
          practiceId: sourceId,
          uploadedBy: scenario.doctor.id,
          entityType: "patient",
          entityId: scenario.patient.id,
          patientId: scenario.patient.id,
          fileName: "synthetic-old-form.pdf",
          fileKey,
          fileUrl: `/api/files/${fileKey}`,
          mimeType: "application/pdf",
          category: "consents",
          source: "consent_signature",
          idempotencyKey: oldFormId,
        })
        .returning();
      await source.ownerDb.insert(schema.consentRequests).values({
        id: oldFormId,
        practiceId: sourceId,
        patientId: scenario.patient.id,
        expiresAt: new Date(),
        title: "Synthetic old form",
        bodyText: "Synthetic old form body",
        status: "signed",
        signerName: "Synthetic Owner",
        signedAt: new Date(),
        fileId: oldFile!.id,
      });
      await source.owner.unsafe("set session_replication_role = default");
      const exportedAt = new Date().toISOString();
      const kept = await withTenantReadOnlySnapshot(source.db, sourceId, (tx) =>
        readPracticeExport(tx, sourceId, exportedAt),
      );
      expect(kept.restoreErrors.join()).toContain(
        "legacy_frozen_pdf_manifest_missing",
      );
      expect(kept.data.soapNotes).toHaveLength(exported.soapNotes.length);
      expect(kept.data.signedConsentEvidence).toHaveLength(1);
      await expect(
        withTenantReadOnlySnapshot(source.db, sourceId, (tx) =>
          exportPracticeData(tx, sourceId, exportedAt),
        ),
      ).rejects.toThrow("failed restore validation");
      await expect(
        withTenant(target.db, unrelated!.id, (tx) =>
          restorePracticeData(tx, unrelated!.id, kept.data, {
            recoveryHoldDb: target!.db,
          }),
        ),
      ).rejects.toThrow("invalid restore data");
    } finally {
      process.env.DATABASE_URL = originalUrl;
      await target?.close();
      await source.close();
    }
  }, 360_000);

  it("backs up and restores one clinic's visit forms, answers and attachments, and no other clinic's", async () => {
    const source = await disposableClinic();
    let target: DisposableClinic | undefined;
    try {
      const db = source.ownerDb;
      const [practice, other] = await db
        .insert(schema.practices)
        .values([
          { name: "Synthetic forms clinic", timezone: "UTC" },
          { name: "Unrelated synthetic forms clinic", timezone: "UTC" },
        ])
        .returning();
      const practiceId = practice!.id;
      const seedForms = async (clinicId: string) => {
        const [location] = await db
          .insert(schema.locations)
          .values({ practiceId: clinicId, name: "Main", isPrimary: true })
          .returning();
        const [staff] = await db
          .insert(schema.users)
          .values({
            practiceId: clinicId,
            name: "Synthetic staff",
            email: `${randomUUID()}@example.invalid`,
            role: "admin",
            passwordHash: "synthetic-not-a-login",
          })
          .returning();
        const [client] = await db
          .insert(schema.clients)
          .values({ practiceId: clinicId, firstName: "Synthetic", lastName: "Owner" })
          .returning();
        const [patient] = await db
          .insert(schema.patients)
          .values({ practiceId: clinicId, clientId: client!.id, name: "Synthetic pet", species: "canine" })
          .returning();
        // Cancelled and removed later, but the intake answers still name it.
        const [appointment] = await db
          .insert(schema.appointments)
          .values({
            practiceId: clinicId,
            clientId: client!.id,
            patientId: patient!.id,
            locationId: location!.id,
            startTime: new Date("2026-12-03T15:00:00.000Z"),
            endTime: new Date("2026-12-03T15:30:00.000Z"),
            deletedAt: new Date("2026-12-02T09:00:00.000Z"),
          })
          .returning();
        const definition = { sections: [{ id: "contact", questions: [] }] };
        const [form, removedForm] = await db
          .insert(schema.forms)
          .values([
            {
              practiceId: clinicId,
              name: "New client and pet",
              status: "published",
              linkId: `synthetic-${randomUUID().slice(0, 8)}`,
              publishedAt: new Date("2026-12-01T09:00:00.000Z"),
              definition,
              revision: 3,
              createdBy: staff!.id,
            },
            {
              practiceId: clinicId,
              name: "Retired boarding form",
              status: "paused",
              linkId: `synthetic-${randomUUID().slice(0, 8)}`,
              publishedAt: new Date("2026-11-01T09:00:00.000Z"),
              definition,
              deletedAt: new Date("2026-12-01T10:00:00.000Z"),
              createdBy: staff!.id,
            },
          ])
          .returning();
        const answers = [{ id: "contact", title: "About you", answers: [{ id: "first", label: "First name", value: "Synthetic" }] }];
        const [filed, waiting] = await db
          .insert(schema.formSubmissions)
          .values([
            {
              practiceId: clinicId,
              formId: form!.id,
              formName: form!.name,
              formRevision: 3,
              source: "link",
              requestId: randomUUID(),
              digest: "c".repeat(64),
              contact: { firstName: "Synthetic", lastName: "Owner" },
              sections: answers,
              status: "filed",
              clientId: client!.id,
              patientIds: [patient!.id],
              appointmentId: appointment!.id,
              filedAt: new Date("2026-12-02T10:00:00.000Z"),
              filedBy: staff!.id,
            },
            {
              practiceId: clinicId,
              formId: removedForm!.id,
              formName: removedForm!.name,
              formRevision: 1,
              source: "link",
              requestId: randomUUID(),
              digest: "d".repeat(64),
              sections: answers,
            },
          ])
          .returning();
        const fileId = randomUUID();
        const fileKey = `${clinicId}/documents/${fileId}`;
        await db.insert(schema.files).values({
          id: fileId,
          practiceId: clinicId,
          uploadedBy: staff!.id,
          fileName: "vaccines.pdf",
          fileKey,
          fileUrl: `/api/files/${fileKey}`,
          mimeType: "application/pdf",
          fileSizeBytes: 12,
          checksumSha256: "e".repeat(64),
          category: "documents",
          source: "owner_form",
          entityType: "patient",
          entityId: patient!.id,
          patientId: patient!.id,
        });
        const upload = (id: string) => ({
          id,
          practiceId: clinicId,
          storageKey: `${clinicId}/form-uploads/${id}`,
          mimeType: "application/pdf",
          bytes: 12,
          sha256: "e".repeat(64),
        });
        const [promoted, unfiled, unsent] = [randomUUID(), randomUUID(), randomUUID()];
        await db.insert(schema.formUploads).values([
          { ...upload(promoted), formId: form!.id, source: "owner", fileName: "vaccines.pdf", submissionId: filed!.id, fileId },
          { ...upload(unfiled), formId: removedForm!.id, source: "owner", fileName: "history.pdf", submissionId: waiting!.id },
          // Attached but never sent: not clinic data.
          { ...upload(unsent), formId: form!.id, source: "owner", fileName: "abandoned.pdf" },
        ]);
        return { form, removedForm, filed, waiting, appointment, promoted, unfiled, unsent };
      };
      const seeded = await seedForms(practiceId);
      const foreign = await seedForms(other!.id);

      const backup = JSON.parse(
        JSON.stringify(
          await withTenantReadOnlySnapshot(source.db, practiceId, (tx) =>
            exportPracticeData(tx, practiceId, new Date().toISOString()),
          ),
        ),
      );
      const ids = (rows: { id: string }[]) => rows.map((row) => row.id).sort();
      expect(ids(backup.forms)).toEqual([seeded.form!.id, seeded.removedForm!.id].sort());
      expect(ids(backup.formSubmissions)).toEqual([seeded.filed!.id, seeded.waiting!.id].sort());
      expect(ids(backup.formUploads)).toEqual([seeded.promoted, seeded.unfiled].sort());
      expect(backup.counts).toMatchObject({ forms: 2, formSubmissions: 2, formUploads: 2 });
      for (const section of ["forms", "formSubmissions", "formUploads"]) {
        for (const row of backup[section]) expect(row.practiceId, section).toBe(practiceId);
      }
      const foreignIds = [
        foreign.form!.id, foreign.removedForm!.id, foreign.filed!.id, foreign.waiting!.id,
        foreign.promoted, foreign.unfiled, foreign.unsent, seeded.unsent,
      ];
      expect(JSON.stringify(backup)).not.toMatch(new RegExp(foreignIds.join("|")));
      // The owner's original answers and contact travel with the backup.
      expect(backup.formSubmissions.find((row: { id: string }) => row.id === seeded.filed!.id))
        .toMatchObject({ status: "filed", contact: { firstName: "Synthetic" }, patientIds: expect.any(Array) });
      // The appointment the intake was filed to stays restorable.
      expect(ids(backup.appointments)).toContain(seeded.appointment!.id);

      target = await disposableClinic();
      await target.ownerDb.insert(schema.practices).values({ id: practiceId, name: "Synthetic forms clinic" });
      const result = await withTenant(target.db, practiceId, (tx) =>
        restorePracticeData(tx, practiceId, backup, { recoveryHoldDb: target!.db }),
      );
      expect(result.restored).toMatchObject({ forms: 2, formSubmissions: 2, formUploads: 2 });
      const restored = JSON.parse(
        JSON.stringify(
          await withTenantReadOnlySnapshot(target.db, practiceId, (tx) =>
            exportPracticeData(tx, practiceId, new Date().toISOString()),
          ),
        ),
      );
      const byId = (rows: { id: string }[]) => [...rows].sort((a, b) => a.id.localeCompare(b.id));
      for (const section of ["forms", "formSubmissions", "formUploads"]) {
        expect(byId(restored[section]), section).toEqual(byId(backup[section]));
      }
    } finally {
      await target?.close();
      await source.close();
    }
  }, 360_000);
});
