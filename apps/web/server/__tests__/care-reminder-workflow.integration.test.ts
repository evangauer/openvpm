import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { describe, expect, it, vi } from "vitest";
import * as schema from "../../../../packages/db/schema/index";
import {
  disposableClinic,
  type DisposableClinic,
} from "./helpers/disposable-clinic";
import { withTenant } from "@/lib/tenant-db";
import {
  exportPracticeData,
  restorePracticeData,
  validatePracticeExportRestore,
} from "@/lib/backup/export";
import {
  careReminderDeliveryContext,
  careReminderDeliveryDecision,
  loadCareReminderCandidate,
} from "@/lib/care-reminder-preview";
vi.mock("@/lib/email", () => ({ sendCareReminder: vi.fn() }));
vi.mock("@/lib/sms", () => ({ sendCareReminderSms: vi.fn() }));
vi.mock("@/lib/audit", () => ({ recordAuditLog: vi.fn() }));
vi.mock("@/lib/webhook-dispatcher", () => ({ dispatchWebhookEvent: vi.fn() }));
const run =
  process.env.CARE_REMINDER_DB_INTEGRATION === "1"
    ? describe.sequential
    : describe.skip;
run(
  "care reminder work and reviewed outreach under real PostgreSQL/RLS",
  () => {
    it("persists edit, assignment, snooze and original import identity; fails stale, foreign and held writes; restores archived references", async () => {
      const f = await disposableClinic();
      let target: DisposableClinic | undefined;
      try {
        const [practice, foreign] = await f.ownerDb
          .insert(schema.practices)
          .values([
            { name: "Fictional Tasks", timezone: "America/New_York" },
            { name: "Foreign Fictional", timezone: "UTC" },
          ])
          .returning();
        const [admin, desk, viewer, retired, foreignUser] = await f.ownerDb
          .insert(schema.users)
          .values([
            {
              practiceId: practice!.id,
              name: "Fictional Admin",
              role: "admin" as const,
              email: "task-admin@example.invalid",
              passwordHash: "not-login",
            },
            {
              practiceId: practice!.id,
              name: "Fictional Desk",
              role: "front_desk" as const,
              email: "task-desk@example.invalid",
              passwordHash: "not-login",
            },
            {
              practiceId: practice!.id,
              name: "Fictional Viewer",
              role: "viewer" as const,
              email: "task-viewer@example.invalid",
              passwordHash: "not-login",
            },
            {
              practiceId: practice!.id,
              name: "Fictional Retired",
              role: "technician" as const,
              email: "task-retired@example.invalid",
              passwordHash: "not-login",
              deletedAt: new Date(),
            },
            {
              practiceId: foreign!.id,
              name: "Foreign Staff",
              role: "admin" as const,
              email: "task-foreign@example.invalid",
              passwordHash: "not-login",
            },
          ])
          .returning();
        const [client, archivedClient, foreignClient] = await f.ownerDb
          .insert(schema.clients)
          .values([
            {
              practiceId: practice!.id,
              firstName: "Casey",
              lastName: "Fictional",
              externalSource: "shepherd",
              externalId: "owner-1",
            },
            {
              practiceId: practice!.id,
              firstName: "Archived",
              lastName: "Fictional",
              deletedAt: new Date(),
            },
            {
              practiceId: foreign!.id,
              firstName: "Foreign",
              lastName: "Fictional",
            },
          ])
          .returning();
        const [maple, juniper, archivedPet, foreignPet] = await f.ownerDb
          .insert(schema.patients)
          .values([
            {
              practiceId: practice!.id,
              clientId: client!.id,
              name: "Maple",
              species: "canine" as const,
              externalSource: "shepherd",
              externalId: "pet-1",
            },
            {
              practiceId: practice!.id,
              clientId: client!.id,
              name: "Juniper",
              species: "feline" as const,
            },
            {
              practiceId: practice!.id,
              clientId: archivedClient!.id,
              name: "Archived pet",
              species: "canine" as const,
              deletedAt: new Date(),
            },
            {
              practiceId: foreign!.id,
              clientId: foreignClient!.id,
              name: "Foreign pet",
              species: "canine" as const,
            },
          ])
          .returning();
        const { careRemindersRouter } =
          await import("../routers/care-reminders");
        const { dataRouter } = await import("../routers/data");
        const context = (user = admin!) => ({
          db: f.db,
          session: {
            user: {
              ...user,
              practiceId: user.practiceId,
              practiceRecoveryHold: false,
            },
          },
        });
        const staff = careRemindersRouter.createCaller(context() as never);
        const view = careRemindersRouter.createCaller(
          context(viewer!) as never,
        );
        const importing = dataRouter.createCaller(context() as never);
        let task = await staff.create({
          patientId: maple!.id,
          title: "Original Maple reminder",
          dueDate: "2026-11-30",
        });
        const otherTask = await staff.create({
          patientId: juniper!.id,
          title: "Juniper reminder",
          dueDate: "2026-12-31",
        });
        const edit = () => ({
          id: task.id,
          expectedUpdatedAt: task.updatedAt.toISOString(),
          title: "Reviewed Maple reminder",
          notes: "Internal task note",
          dueDate: "2026-12-02",
          assignedTo: desk!.id,
        });
        await expect(view.update(edit())).rejects.toMatchObject({
          code: "FORBIDDEN",
        });
        await expect(view.assignees()).rejects.toMatchObject({
          code: "FORBIDDEN",
        });
        await expect(
          staff.create({
            patientId: foreignPet!.id,
            title: "Invalid",
            dueDate: "2026-12-02",
          }),
        ).rejects.toMatchObject({ code: "NOT_FOUND" });
        await expect(
          staff.create({
            patientId: archivedPet!.id,
            title: "Invalid",
            dueDate: "2026-12-02",
          }),
        ).rejects.toMatchObject({ code: "NOT_FOUND" });
        for (const assignee of [foreignUser!, viewer!, retired!])
          await expect(
            staff.update({ ...edit(), assignedTo: assignee.id }),
          ).rejects.toMatchObject({ code: "BAD_REQUEST" });
        await expect(
          f.ownerDb
            .update(schema.careReminders)
            .set({ assignedTo: foreignUser!.id })
            .where(eq(schema.careReminders.id, task.id)),
        ).rejects.toThrow();
        expect(await f.db.select().from(schema.careReminders)).toEqual([]);
        expect((await staff.assignees()).map((row) => row.id).sort()).toEqual(
          [admin!.id, desk!.id].sort(),
        );
        task = await staff.update(edit());
        const stale = edit();
        const concurrent = await Promise.allSettled([
          staff.update({ ...stale, title: "Concurrent edit" }),
          staff.snooze({
            id: task.id,
            expectedUpdatedAt: stale.expectedUpdatedAt,
            until: "2099-01-01",
          }),
        ]);
        expect(
          concurrent.filter((result) => result.status === "fulfilled"),
        ).toHaveLength(1);
        expect(
          concurrent.filter((result) => result.status === "rejected"),
        ).toMatchObject([{ reason: { code: "CONFLICT" } }]);
        const readTask = async () =>
          (
            await f.ownerDb
              .select()
              .from(schema.careReminders)
              .where(eq(schema.careReminders.id, task.id))
          )[0]!;
        task = await readTask();
        task = await staff.snooze({
          id: task.id,
          expectedUpdatedAt: task.updatedAt.toISOString(),
          until: "2099-01-01",
        });
        expect(task.dueDate).toBe("2026-12-02");
        const open = await staff.list({ status: "open" });
        expect(open.items.map((row) => row.id)).toEqual([otherTask.id]);
        expect(open.counts.snoozed).toBe(1);
        expect(
          (await staff.list({ status: "snoozed" })).items.map((row) => row.id),
        ).toEqual([task.id]);
        const preview = await staff.previewOutreach({
          reminderId: task.id,
          channel: "sms",
        });
        expect(preview).toMatchObject({
          eligible: false,
          patientName: "Maple",
          clientName: "Casey Fictional",
        });
        expect(preview.reason).toContain("Snoozed until");
        await expect(
          staff.sendOutreach({
            reminderId: task.id,
            channel: "sms",
            requestId: randomUUID(),
            previewFingerprint: preview.fingerprint,
          }),
        ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
        task = await staff.snooze({
          id: task.id,
          expectedUpdatedAt: task.updatedAt.toISOString(),
          until: null,
        });
        await expect(
          staff.sendOutreach({
            reminderId: task.id,
            channel: "sms",
            requestId: randomUUID(),
            previewFingerprint: preview.fingerprint,
          }),
        ).rejects.toMatchObject({ code: "CONFLICT" });
        await expect(
          staff.snooze({
            id: task.id,
            expectedUpdatedAt: task.updatedAt.toISOString(),
            until: "2020-01-01",
          }),
        ).rejects.toMatchObject({ code: "BAD_REQUEST" });
        // Equal wall-clock edits still advance the visible revision by >=1ms.
        const previousVersion = task.updatedAt.getTime();
        const now = vi
          .spyOn(Date, "now")
          .mockReturnValue(task.updatedAt.getTime());
        task = await staff.update({
          ...edit(),
          expectedUpdatedAt: task.updatedAt.toISOString(),
        });
        now.mockRestore();
        expect(task.updatedAt.getTime()).toBe(previousVersion + 1);
        await f.ownerDb
          .update(schema.users)
          .set({ deletedAt: new Date() })
          .where(eq(schema.users.id, desk!.id));
        // Historical assignment survives an unrelated edit; a new retired assignment was rejected above.
        task = await staff.update({
          ...edit(),
          expectedUpdatedAt: task.updatedAt.toISOString(),
          title: "Retain previous staff",
        });
        expect(task.assignedTo).toBe(desk!.id);
        task = await staff.snooze({
          id: task.id,
          expectedUpdatedAt: task.updatedAt.toISOString(),
          until: "2099-01-01",
        });
        task = (await staff.setCompleted({
          id: task.id,
          expectedUpdatedAt: task.updatedAt.toISOString(),
          completed: true,
        })) as typeof task;
        expect(task).toMatchObject({
          status: "completed",
          snoozedUntil: null,
          completedBy: admin!.id,
        });
        task = (await staff.setCompleted({
          id: task.id,
          expectedUpdatedAt: task.updatedAt.toISOString(),
          completed: false,
        })) as typeof task;
        const beforeMixed = task;
        await expect(
          staff.setDismissed({
            dismissed: true,
            reason: "Invalid duplicate",
            items: [
              { id: task.id, expectedUpdatedAt: task.updatedAt.toISOString() },
              {
                id: otherTask.id,
                expectedUpdatedAt: new Date(0).toISOString(),
              },
            ],
          }),
        ).rejects.toMatchObject({ code: "CONFLICT" });
        expect(await readTask()).toEqual(beforeMixed);
        task = await staff.snooze({
          id: task.id,
          expectedUpdatedAt: task.updatedAt.toISOString(),
          until: "2099-01-01",
        });
        await staff.setDismissed({
          dismissed: true,
          reason: "Duplicate task",
          items: [
            { id: task.id, expectedUpdatedAt: task.updatedAt.toISOString() },
          ],
        });
        task = await readTask();
        expect(task).toMatchObject({ status: "dismissed", snoozedUntil: null });
        await staff.setDismissed({
          dismissed: false,
          items: [
            { id: task.id, expectedUpdatedAt: task.updatedAt.toISOString() },
          ],
        });
        task = await readTask();
        // Stored original import fingerprint remains authoritative after staff edits.
        const csv =
          "Reminder ID,Patient ID,Reminder,Date Due\nlegacy-1,pet-1,Imported original,2026-12-03";
        const intent = {
          csv,
          source: "shepherd",
          migrationProtocol: "reviewed-v1" as const,
        };
        const plan = await importing.importCareRemindersCsv({
          ...intent,
          dryRun: true,
        });
        expect(plan).toMatchObject({ willInsert: 1, errors: [] });
        const committed = await importing.importCareRemindersCsv({
          ...intent,
          dryRun: false,
          previewToken: (plan as { previewToken: string }).previewToken,
        });
        expect(committed).toMatchObject({ imported: 1 });
        let imported = (
          await f.ownerDb
            .select()
            .from(schema.careReminders)
            .where(eq(schema.careReminders.externalId, "legacy-1"))
        )[0]!;
        const fingerprint = imported.importFingerprint;
        imported = await staff.update({
          id: imported.id,
          expectedUpdatedAt: imported.updatedAt.toISOString(),
          title: "Clinic edited imported title",
          dueDate: "2027-01-01",
          notes: "Changed internal note",
          assignedTo: admin!.id,
        });
        imported = await staff.snooze({
          id: imported.id,
          expectedUpdatedAt: imported.updatedAt.toISOString(),
          until: "2099-01-01",
        });
        await staff.setCompleted({
          id: imported.id,
          expectedUpdatedAt: imported.updatedAt.toISOString(),
          completed: true,
        });
        const retry = await importing.importCareRemindersCsv({
          ...intent,
          dryRun: true,
        });
        expect(retry).toMatchObject({
          duplicates: 1,
          willInsert: 0,
          errors: [expect.stringContaining("already imported")],
        });
        expect(
          (
            await f.ownerDb
              .select()
              .from(schema.careReminders)
              .where(eq(schema.careReminders.id, imported.id))
          )[0],
        ).toMatchObject({
          importFingerprint: fingerprint,
          title: "Clinic edited imported title",
          status: "completed",
        });
        expect(
          await importing.importCareRemindersCsv({
            ...intent,
            csv: csv.replace("Imported original", "Changed source"),
            dryRun: true,
          }),
        ).toMatchObject({
          willInsert: 0,
          errors: [expect.stringContaining("different")],
        });
        await f.ownerDb
          .update(schema.practices)
          .set({
            recoveryHold: true,
            recoveryHoldReason: "Synthetic restore",
            recoveryHoldSetAt: new Date(),
          })
          .where(eq(schema.practices.id, practice!.id));
        await expect(
          staff.update({
            ...edit(),
            expectedUpdatedAt: task.updatedAt.toISOString(),
          }),
        ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
        await expect(
          staff.snooze({
            id: task.id,
            expectedUpdatedAt: task.updatedAt.toISOString(),
            until: null,
          }),
        ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
        await f.ownerDb
          .update(schema.practices)
          .set({ recoveryHold: false })
          .where(eq(schema.practices.id, practice!.id));
        // The clinic date, not UTC date, determines when a snooze wakes.
        await f.ownerDb
          .update(schema.careReminders)
          .set({ snoozedUntil: "2026-12-01" })
          .where(eq(schema.careReminders.id, task.id));
        const candidate = await withTenant(f.db, practice!.id, (tx) =>
          loadCareReminderCandidate(tx, practice!.id, task.id),
        );
        const delivery = await withTenant(f.db, practice!.id, (tx) =>
          careReminderDeliveryContext(tx, practice!.id, []),
        );
        expect(
          careReminderDeliveryDecision(
            candidate,
            "sms",
            delivery,
            new Date("2026-12-01T04:59:00Z"),
          ).reason,
        ).toContain("Snoozed");
        expect(
          careReminderDeliveryDecision(
            candidate,
            "sms",
            delivery,
            new Date("2026-12-01T05:00:00Z"),
          ).reason,
        ).not.toContain("Snoozed");
        // A reminder can be the sole reference retaining an archived chart/household.
        const [archivedTask] = await f.ownerDb
          .insert(schema.careReminders)
          .values({
            practiceId: practice!.id,
            patientId: archivedPet!.id,
            title: "Historical task",
            dueDate: "2026-12-01",
            assignedTo: retired!.id,
            createdBy: admin!.id,
          })
          .returning();
        expect(
          (await staff.list({ status: "all" })).items.some(
            (row) => row.id === archivedTask!.id,
          ),
        ).toBe(false);
        const backup = JSON.parse(
          JSON.stringify(
            await withTenant(f.db, practice!.id, (tx) =>
              exportPracticeData(tx, practice!.id, new Date().toISOString()),
            ),
          ),
        );
        expect(validatePracticeExportRestore(backup)).toEqual({
          valid: true,
          errors: [],
        });
        expect(backup.patients.map((row: { id: string }) => row.id)).toContain(
          archivedPet!.id,
        );
        expect(backup.clients.map((row: { id: string }) => row.id)).toContain(
          archivedClient!.id,
        );
        target = await disposableClinic();
        const [destination] = await target.ownerDb
          .insert(schema.practices)
          .values({ name: "Restored fictional tasks" })
          .returning();
        await withTenant(target.db, destination!.id, (tx) =>
          restorePracticeData(tx, destination!.id, backup, {
            recoveryHoldDb: target!.db,
          }),
        );
        const restored = await target.ownerDb
          .select()
          .from(schema.careReminders);
        expect(
          restored.find((row) => row.id === archivedTask!.id),
        ).toMatchObject({
          assignedTo: retired!.id,
          patientId: archivedPet!.id,
        });
        expect(restored.find((row) => row.id === task.id)).toMatchObject({
          assignedTo: desk!.id,
          snoozedUntil: "2026-12-01",
        });
        expect(
          (
            await target.ownerDb
              .select()
              .from(schema.practices)
              .where(eq(schema.practices.id, destination!.id))
          )[0]?.recoveryHold,
        ).toBe(true);
        expect(await f.ownerDb.select().from(schema.communications)).toEqual(
          [],
        );
        const { sendCareReminder } = await import("@/lib/email");
        const { sendCareReminderSms } = await import("@/lib/sms");
        expect(sendCareReminder).not.toHaveBeenCalled();
        expect(sendCareReminderSms).not.toHaveBeenCalled();
      } finally {
        vi.restoreAllMocks();
        await target?.close();
        await f.close();
      }
    }, 240000);
  },
);
