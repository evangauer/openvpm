import { randomBytes, randomUUID, createHash } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { NextRequest } from "next/server";
import { describe, expect, it, vi } from "vitest";
import * as schema from "../../../../packages/db/schema/index";
import {
  disposableClinic,
  type DisposableClinic,
} from "./helpers/disposable-clinic";
import { runGoldenClinic } from "./helpers/golden-clinic";
import { withTenant } from "@/lib/tenant-db";
import { hashPortalSessionToken } from "@/lib/portal/tokens";
import { portalSessionCookieName } from "@/lib/portal/session";

vi.mock("@/lib/webhook-dispatcher", () => ({ dispatchWebhookEvent: vi.fn() }));
vi.mock("@/lib/rate-limit", () => ({
  rateLimit: vi.fn(async () => ({ success: true })),
}));
const storage = vi.hoisted(() => ({ primary: vi.fn(), replica: vi.fn() }));
vi.mock("@/lib/s3", async (original) => ({
  ...(await original<typeof import("@/lib/s3")>()),
  readPrimaryObject: storage.primary,
  readReplicaObject: storage.replica,
}));
const run =
  process.env.OWNER_DOCUMENT_DB_INTEGRATION === "1"
    ? describe.sequential
    : describe.skip;
run(
  "reviewed owner publications with PostgreSQL, RLS and real portal sessions",
  () => {
    it("preserves finalized versions, review identity, operation replay, revocation, downloads and recoverable historical evidence", async () => {
      const originalUrl = process.env.DATABASE_URL;
      const source = await disposableClinic();
      let target: DisposableClinic | undefined;
      try {
        process.env.DATABASE_URL = source.appUrl;
        const scenario = await runGoldenClinic(source);
        const {
          practice,
          patient,
          client,
          appointment,
          doctor,
          context,
          completed,
        } = scenario;
        const [
          { ownerDocumentsRouter },
          { portalRouter },
          { encountersRouter },
          { patientsRouter },
          { GET },
          backupLib,
        ] = await Promise.all([
          import("../routers/owner-documents"),
          import("../routers/portal"),
          import("../routers/encounters"),
          import("../routers/patients"),
          import("@/app/api/portal/documents/[shareId]/route"),
          import("@/lib/backup/export"),
        ]);
        const staff = ownerDocumentsRouter.createCaller(context()),
          encounters = encountersRouter.createCaller(context());
        const [second] = await source.ownerDb
          .insert(schema.patients)
          .values({
            practiceId: practice.id,
            clientId: client.id,
            name: "Juniper Fictional",
            species: "feline",
          })
          .returning();
        const [otherClient] = await source.ownerDb
          .insert(schema.clients)
          .values({
            practiceId: practice.id,
            firstName: "Another",
            lastName: "Household",
          })
          .returning();
        const [desk] = await source.ownerDb
          .insert(schema.users)
          .values({
            practiceId: practice.id,
            email: `${randomUUID()}@example.invalid`,
            passwordHash: "not-a-login",
            name: "Synthetic front desk",
            role: "front_desk",
          })
          .returning();
        const portal = (id = client.id) =>
          portalRouter.createCaller({
            db: source.db,
            portalClient: { id, practiceId: practice.id },
            portalSessionId: randomUUID(),
            ip: "127.0.0.1",
          } as never);
        await source.ownerDb
          .update(schema.visitCloseouts)
          .set({
            clinicalFinalizedAt: sql`date_trunc('milliseconds', clinical_finalized_at) + interval '0.000123 seconds'`,
            dischargeInstructions:
              "\t First reviewed instruction \r\n\u00a0Second instruction\u00a0\n\t",
          })
          .where(eq(schema.visitCloseouts.id, completed.closeout.id));
        const preview = await staff.previewAftercare({
          appointmentId: appointment.id,
        });
        const input = {
          appointmentId: appointment.id,
          expectedPatientId: patient.id,
          expectedClientId: client.id,
          expectedHash: preview.contentHash,
          operationId: randomUUID(),
          reviewed: true as const,
        };
        await expect(
          ownerDocumentsRouter
            .createCaller(context(desk!))
            .publishAftercare(input),
        ).rejects.toMatchObject({ code: "FORBIDDEN" });
        await expect(
          ownerDocumentsRouter
            .createCaller(context(scenario.foreignDoctor))
            .previewAftercare({ appointmentId: appointment.id }),
        ).rejects.toMatchObject({ code: "NOT_FOUND" });
        await expect(
          staff.publishAftercare({ ...input, expectedPatientId: second!.id }),
        ).rejects.toMatchObject({ code: "CONFLICT" });
        await expect(
          staff.publishAftercare({
            ...input,
            expectedClientId: otherClient!.id,
          }),
        ).rejects.toMatchObject({ code: "CONFLICT" });
        await expect(
          staff.publishAftercare({ ...input, expectedHash: "0".repeat(64) }),
        ).rejects.toMatchObject({ code: "CONFLICT" });
        const published = await Promise.all([
          staff.publishAftercare(input),
          staff.publishAftercare(input),
        ]);
        const first = published[0]!;
        expect(published[1]!.id).toBe(first.id);
        expect(first.version).toBe(1);
        expect(first.publishedBy).toBe(doctor.id);
        expect(first.snapshot).toEqual(preview.snapshot);
        const visible = await portal().getDocument({ id: first.id });
        expect(visible.snapshot).toEqual(preview.snapshot);
        expect(JSON.stringify(visible)).not.toContain(
          "Synthetic internal note",
        );
        expect(JSON.stringify(visible)).not.toContain("subjective");
        expect(await portal().getDocuments({ patientId: second!.id })).toEqual(
          [],
        );
        expect(await portal(otherClient!.id).getDocuments({})).toEqual([]);
        await expect(
          portal(otherClient!.id).getDocument({ id: first.id }),
        ).rejects.toMatchObject({ code: "NOT_FOUND" });
        const token = randomBytes(32).toString("hex"),
          otherToken = randomBytes(32).toString("hex");
        await source.ownerDb.insert(schema.portalSessions).values(
          [token, otherToken].map((raw, index) => ({
            practiceId: practice.id,
            clientId: index ? otherClient!.id : client.id,
            tokenHash: hashPortalSessionToken(raw),
            expiresAt: new Date(Date.now() + 3_600_000),
          })),
        );
        const download = (id: string, cookie = token) =>
          GET(
            new NextRequest(`http://localhost/api/portal/documents/${id}`, {
              headers: { cookie: `${portalSessionCookieName()}=${cookie}` },
            }),
            { params: Promise.resolve({ shareId: id }) },
          );
        const pdf = await download(first.id);
        expect(pdf.status).toBe(200);
        expect(pdf.headers.get("Content-Type")).toBe("application/pdf");
        expect(pdf.headers.get("Cache-Control")).toBe("private, no-store");
        expect(pdf.headers.get("X-Content-Type-Options")).toBe("nosniff");
        expect(
          Buffer.from(await pdf.arrayBuffer())
            .subarray(0, 4)
            .toString(),
        ).toBe("%PDF");
        expect((await download(first.id, otherToken)).status).toBe(404);
        expect((await download(first.id, "")).status).toBe(404);
        const opened = await encounters.reopenClinical({
          appointmentId: appointment.id,
          expectedRevision: completed.closeout.revision,
          reason: "Add explicit owner follow-up instructions",
        });
        expect(
          (await staff.previewAftercare({ appointmentId: appointment.id }))
            .contentHash,
        ).toBe(preview.contentHash);
        expect((await portal().getDocument({ id: first.id })).snapshot).toEqual(
          first.snapshot,
        );
        const amended = await encounters.finalizeClinical({
          appointmentId: appointment.id,
          expectedRevision: opened.revision,
          diagnosisSummary: "Updated synthetic assessment",
          dischargeInstructions: "Updated reviewed home care",
          warningSigns: "Updated synthetic warning signs",
          prescriptionDisposition: "not_needed",
          followUpDisposition: "none",
          followUpAppointmentId: null,
          followUpNotes: "Call the fictional clinic for follow-up.",
        });
        expect(amended.amendmentHistory).toHaveLength(1);
        await expect(
          staff.publishAftercare({ ...input, operationId: randomUUID() }),
        ).rejects.toMatchObject({ code: "CONFLICT" });
        const revised = await staff.previewAftercare({
          appointmentId: appointment.id,
        });
        const secondInput = {
          ...input,
          expectedHash: revised.contentHash,
          operationId: randomUUID(),
        };
        const secondShare = await staff.publishAftercare(secondInput);
        expect(secondShare.version).toBe(2);
        expect(secondShare.previousShareId).toBe(first.id);
        expect(
          (await portal().getDocument({ id: first.id })).newerShareId,
        ).toBe(secondShare.id);
        // A different operation must be remembered even when its reviewed content is identical.
        const sameContentOperation = {
          ...secondInput,
          operationId: randomUUID(),
        };
        const third = await staff.publishAftercare(sameContentOperation);
        expect(third.version).toBe(3);
        expect(third.id).not.toBe(secondShare.id);
        await staff.revoke({
          id: third.id,
          reason: "Superseded publication is withdrawn",
        });
        expect((await staff.publishAftercare(sameContentOperation)).id).toBe(
          third.id,
        );
        expect((await download(third.id)).status).toBe(404);
        expect(
          await source.ownerDb.select().from(schema.ownerDocumentShares),
        ).toHaveLength(3);
        await staff.revoke({
          id: first.id,
          reason: "Old instructions are withdrawn",
        });
        await staff.revoke({
          id: first.id,
          reason: "Old instructions are withdrawn",
        });
        await expect(
          staff.revoke({ id: first.id, reason: "A changed revocation reason" }),
        ).rejects.toMatchObject({ code: "CONFLICT" });
        await expect(
          portal().getDocument({ id: first.id }),
        ).rejects.toMatchObject({ code: "NOT_FOUND" });
        expect((await download(first.id)).status).toBe(404);
        await expect(
          withTenant(source.db, practice.id, (tx) =>
            tx
              .update(schema.ownerDocumentShares)
              .set({ title: "Changed title" })
              .where(eq(schema.ownerDocumentShares.id, secondShare.id)),
          ),
        ).rejects.toThrow();
        await expect(
          withTenant(source.db, practice.id, (tx) =>
            tx
              .update(schema.ownerDocumentShares)
              .set({ revokedAt: null, revokedBy: null, revokeReason: null })
              .where(eq(schema.ownerDocumentShares.id, first.id)),
          ),
        ).rejects.toThrow();
        await expect(
          withTenant(source.db, practice.id, (tx) =>
            tx
              .delete(schema.ownerDocumentShares)
              .where(eq(schema.ownerDocumentShares.id, first.id)),
          ),
        ).rejects.toThrow();
        expect(
          await withTenant(source.db, scenario.foreignDoctor.practiceId, (tx) =>
            tx.select().from(schema.ownerDocumentShares),
          ),
        ).toEqual([]);
        // Clinical writes already hold a visit lock before FK/patient share locks.
        // Publication must not take an incompatible patient update lock first.
        let locked!: () => void, proceed!: () => void;
        const hasLock = new Promise<void>((resolve) => {
            locked = resolve;
          }),
          canProceed = new Promise<void>((resolve) => {
            proceed = resolve;
          });
        const clinical = withTenant(source.db, practice.id, async (tx) => {
          await tx
            .select({ id: schema.appointments.id })
            .from(schema.appointments)
            .where(eq(schema.appointments.id, appointment.id))
            .for("update");
          locked();
          await canProceed;
          await tx
            .select({ id: schema.patients.id })
            .from(schema.patients)
            .where(eq(schema.patients.id, patient.id))
            .for("share");
        });
        await hasLock;
        const publishing = staff.publishAftercare(secondInput);
        let waiting = false;
        try {
          for (let attempt = 0; attempt < 100; attempt++) {
            const rows =
              await source.owner`select 1 from pg_stat_activity where datname=current_database() and wait_event_type='Lock' and query like '%appointments%'`;
            if (rows.length) {
              waiting = true;
              break;
            }
            await new Promise((resolve) => setTimeout(resolve, 10));
          }
        } finally {
          proceed();
        }
        expect(waiting).toBe(true);
        await clinical;
        expect((await publishing).id).toBe(secondShare.id);
        // DB defense in depth rejects fabricated or malformed new clinical evidence.
        const currentRow = (
          await source.ownerDb
            .select()
            .from(schema.ownerDocumentShares)
            .where(eq(schema.ownerDocumentShares.id, third.id))
        )[0]!;
        for (const snapshot of [
          {
            formatVersion: 1,
            clinicalFinalizedAt: currentRow.sourceFinalizedAt!.toISOString(),
          },
          { ...currentRow.snapshot!, diagnosis: "Fabricated diagnosis" },
          { ...currentRow.snapshot!, followUpDate: "Invented follow-up" },
          {
            ...currentRow.snapshot!,
            medications: [
              {
                name: "Invented",
                dosage: "None",
                frequency: "None",
                instructions: null,
                privateField: "hidden",
              },
            ],
          },
        ]) {
          await expect(
            withTenant(source.db, practice.id, (tx) =>
              tx.insert(schema.ownerDocumentShares).values({
                ...currentRow,
                id: randomUUID(),
                operationId: randomUUID(),
                version: 4,
                previousShareId: third.id,
                publishedAt: new Date(),
                revokedAt: null,
                revokedBy: null,
                revokeReason: null,
                snapshot: snapshot as any,
              }),
            ),
          ).rejects.toThrow();
        }
        // An older transaction can acquire the publication lock later. Its publication
        // time must follow the actual serialized version order, not transaction start.
        let started!: () => void, release!: () => void;
        const olderStarted = new Promise<void>((resolve) => {
          started = resolve;
        });
        const allowOlder = new Promise<void>((resolve) => {
          release = resolve;
        });
        const older = withTenant(source.db, practice.id, async (tx) => {
          started();
          await allowOlder;
          return ownerDocumentsRouter
            .createCaller({ ...context(), db: tx })
            .publishAftercare({ ...secondInput, operationId: randomUUID() });
        });
        await olderStarted;
        let fourth: Awaited<ReturnType<typeof staff.publishAftercare>>;
        try {
          fourth = await staff.publishAftercare({
            ...secondInput,
            operationId: randomUUID(),
          });
        } finally {
          release();
        }
        const fifth = await older;
        expect(fourth!.version).toBe(4);
        expect(fifth.version).toBe(5);
        expect(fifth.publishedAt.getTime()).toBeGreaterThanOrEqual(
          fourth!.publishedAt.getTime(),
        );
        // Verified file bytes are explicitly reviewed and pinned; private attachments remain absent.
        const body = Buffer.from(
            "Synthetic reviewed owner document. Terminal content.",
          ),
          checksum = createHash("sha256").update(body).digest("hex");
        const [file] = await source.ownerDb
          .insert(schema.files)
          .values({
            practiceId: practice.id,
            uploadedBy: doctor.id,
            patientId: second!.id,
            fileKey: `${practice.id}/documents/synthetic.txt`,
            fileName: "synthetic.txt",
            fileUrl: `/api/files/${practice.id}/documents/synthetic.txt`,
            mimeType: "text/plain",
            fileSizeBytes: body.length,
            category: "documents",
            checksumSha256: checksum,
            objectVersionId: "v1",
            storageStatus: "available",
            storageVerifiedAt: new Date(),
          })
          .returning();
        const fileInput = {
          patientId: second!.id,
          fileId: file!.id,
          expectedClientId: client.id,
          title: "Reviewed visit document",
          expectedChecksum: checksum,
          expectedVersionId: "v1",
          operationId: randomUUID(),
          reviewed: true as const,
        };
        await expect(
          staff.publishFile({
            ...fileInput,
            expectedClientId: otherClient!.id,
          }),
        ).rejects.toMatchObject({ code: "CONFLICT" });
        await expect(
          ownerDocumentsRouter
            .createCaller(context(desk!))
            .publishFile(fileInput),
        ).rejects.toMatchObject({ code: "FORBIDDEN" });
        const sharedFile = await staff.publishFile(fileInput);
        expect(await portal().getDocument({ id: sharedFile.id })).toMatchObject(
          {
            patientName: second!.name,
            clientName: `${client.firstName} ${client.lastName}`,
          },
        );
        storage.primary.mockResolvedValue({
          status: "available",
          body,
          versionId: "v1",
        });
        storage.replica.mockResolvedValue({ status: "missing" });
        expect(await (await download(sharedFile.id)).text()).toBe(
          body.toString(),
        );
        storage.primary.mockResolvedValue({
          status: "available",
          body: Buffer.from("Tampered"),
          versionId: "v1",
        });
        expect((await download(sharedFile.id)).status).toBe(503);
        await source.ownerDb
          .update(schema.files)
          .set({ storageStatus: "unverified" })
          .where(eq(schema.files.id, file!.id));
        storage.primary.mockClear();
        expect((await download(sharedFile.id)).status).toBe(503);
        expect(storage.primary).not.toHaveBeenCalled();
        await source.ownerDb
          .update(schema.files)
          .set({ storageStatus: "available", objectVersionId: "v2" })
          .where(eq(schema.files.id, file!.id));
        expect((await staff.publishFile(fileInput)).id).toBe(sharedFile.id);
        await expect(
          staff.publishFile({ ...fileInput, operationId: randomUUID() }),
        ).rejects.toMatchObject({ code: "CONFLICT" });
        storage.primary.mockImplementation(
          async (_key: string, options: { versionId?: string }) =>
            options.versionId === "v2"
              ? { status: "available", body, versionId: "v2" }
              : { status: "missing" },
        );
        expect(await (await download(sharedFile.id)).text()).toBe(
          body.toString(),
        );
        await source.ownerDb
          .update(schema.files)
          .set({ checksumSha256: "0".repeat(64) })
          .where(eq(schema.files.id, file!.id));
        expect((await download(sharedFile.id)).status).toBe(503);
        await source.ownerDb
          .update(schema.files)
          .set({ checksumSha256: checksum })
          .where(eq(schema.files.id, file!.id));
        const merge = await patientsRouter
          .createCaller(context())
          .previewMerge({ keepId: patient.id, mergeId: second!.id });
        expect(merge.allowed).toBe(false);
        // Historical reviewer changes do not erase attribution or prevent a valid owner restore.
        await source.ownerDb
          .update(schema.users)
          .set({ role: "viewer", deletedAt: new Date() })
          .where(eq(schema.users.id, doctor.id));
        const backup = JSON.parse(
          JSON.stringify(
            await backupLib.exportPracticeData(
              source.ownerDb,
              practice.id,
              new Date().toISOString(),
            ),
          ),
        );
        expect(backupLib.validatePracticeExportRestore(backup)).toMatchObject({
          valid: true,
        });
        for (const mutate of [
          (b: any) =>
            (b.ownerDocumentShares.find(
              (row: any) => row.kind === "aftercare",
            ).snapshot.diagnosis = "Tampered"),
          (b: any) => (b.ownerDocumentShares[0].clientId = otherClient!.id),
          (b: any) =>
            (b.ownerDocumentShares[0].previousShareId =
              b.ownerDocumentShares[0].id),
          (b: any) => {
            const row = b.ownerDocumentShares.find(
              (s: any) => s.kind === "aftercare",
            );
            row.snapshot.followUpDate = "Invented follow-up";
            row.contentHash = createHash("sha256")
              .update(JSON.stringify(row.snapshot))
              .digest("hex");
          },
        ]) {
          const bad = structuredClone(backup);
          mutate(bad);
          expect(backupLib.validatePracticeExportRestore(bad).valid).toBe(
            false,
          );
        }
        backup.ownerDocumentShares.reverse();
        process.env.DATABASE_URL = originalUrl;
        target = await disposableClinic();
        await target.ownerDb
          .insert(schema.practices)
          .values({ id: practice.id, name: "Synthetic recovered clinic" });
        const restored = await backupLib.restorePracticeData(
          target.ownerDb,
          practice.id,
          backup,
          { allowOwnerLegalEvidenceRestore: true },
        );
        expect(restored.restored.ownerDocumentShares).toBe(6);
        const restoredRows = await target.ownerDb
          .select()
          .from(schema.ownerDocumentShares);
        const normalized = (rows: any[]) =>
          JSON.parse(JSON.stringify(rows)).sort((a: any, b: any) =>
            a.id.localeCompare(b.id),
          );
        expect(normalized(restoredRows)).toEqual(
          normalized(backup.ownerDocumentShares),
        );
        expect(
          (
            await target.ownerDb
              .select()
              .from(schema.files)
              .where(eq(schema.files.id, file!.id))
          )[0]!.storageStatus,
        ).toBe("unverified");
      } finally {
        process.env.DATABASE_URL = originalUrl;
        await target?.close();
        await source.close();
      }
    }, 240_000);
  },
);
