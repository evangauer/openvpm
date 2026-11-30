import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { describe, expect, it, vi } from "vitest";
import * as schema from "../../../../packages/db/schema/index";
import type { Database } from "@openpims/db/client";
import { disposableClinic } from "./helpers/disposable-clinic";
import { withTenant } from "@/lib/tenant-db";
const state = vi.hoisted(() => ({ db: null as Database | null }));
vi.mock("@openpims/db/client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@openpims/db/client")>();
  return {
    ...actual,
    db: new Proxy({} as Database, {
      get: (_target, key) => {
        if (!state.db)
          throw Error("Disposable delivery database not initialized");
        const value = Reflect.get(state.db, key);
        return typeof value === "function" ? value.bind(state.db) : value;
      },
    }),
  };
});
vi.mock("@/lib/email", () => ({ sendCareReminder: vi.fn() }));
vi.mock("@/lib/outbound-email-security", () => ({
  assertOutboundEmailAllowed: vi.fn(),
}));
vi.mock("@/lib/audit", () => ({ recordAuditLog: vi.fn() }));
vi.mock("@/lib/alerts", () => ({ alertOps: vi.fn() }));
const run =
  process.env.CARE_REMINDER_DB_INTEGRATION === "1"
    ? describe.sequential
    : describe.skip;
run(
  "reviewed care-reminder delivery with durable database claims and simulated transport",
  () => {
    it("reconciles response loss and ambiguity, binds the destination, and serializes patient state through dispatch", async () => {
      const f = await disposableClinic();
      state.db = f.db;
      try {
        vi.stubEnv("HOSTED_BILLING_ENABLED", "false");
        vi.stubEnv("NEXT_PUBLIC_DEMO_MODE", "false");
        vi.stubEnv("TELNYX_API_KEY", "unit-test-no-provider-call");
        vi.stubEnv("MESSAGING_REGISTERED_DISPLAY_NAME", "Fictional Clinic");
        const offset = new Date().getUTCHours() - 12;
        const timezone = `Etc/GMT${offset >= 0 ? "+" : ""}${offset}`;
        const [practice] = await f.ownerDb
          .insert(schema.practices)
          .values({ name: "Fictional Clinic", timezone })
          .returning();
        const [user] = await f.ownerDb
          .insert(schema.users)
          .values({
            practiceId: practice!.id,
            name: "Fictional Staff",
            email: "staff@example.invalid",
            passwordHash: "not-login",
            role: "admin",
          })
          .returning();
        // The transports are mocked below. These contact shapes exercise policy;
        // no provider connection, carrier delivery or real email is attempted.
        const [client, other] = await f.ownerDb
          .insert(schema.clients)
          .values([
            {
              practiceId: practice!.id,
              firstName: "Casey",
              lastName: "Fictional",
              email: "casey@fictional-care-check.net",
              phone: "+12025551212",
              smsConsent: true,
            },
            {
              practiceId: practice!.id,
              firstName: "Other",
              lastName: "Fictional",
              email: "other@fictional-care-check.net",
            },
          ])
          .returning();
        const [pet] = await f.ownerDb
          .insert(schema.patients)
          .values({
            practiceId: practice!.id,
            clientId: client!.id,
            name: "Maple",
            species: "canine",
          })
          .returning();
        const [location] = await f.ownerDb
          .insert(schema.locations)
          .values({ practiceId: practice!.id, name: "Fictional location" })
          .returning();
        await f.ownerDb
          .insert(schema.locationMessaging)
          .values({
            practiceId: practice!.id,
            locationId: location!.id,
            provider: "telnyx",
            senderE164: "+12025550123",
            registrationStatus: "active",
            enabled: true,
          });
        const { careRemindersRouter } =
          await import("../routers/care-reminders");
        const { sendCareReminder } = await import("@/lib/email");
        const { telnyxProvider } = await import("@/lib/messaging/telnyx");
        const transport = vi
          .spyOn(telnyxProvider, "send")
          .mockImplementation(async () => ({
            status: "accepted",
            id: randomUUID(),
          }));
        const staff = careRemindersRouter.createCaller({
          db: f.db,
          session: { user },
        } as never);
        const create = (title: string) =>
          staff.create({ patientId: pet!.id, title, dueDate: "2026-12-01" });
        const task = await create("Reviewed email");
        const preview = await staff.previewOutreach({
          reminderId: task.id,
          channel: "email",
        });
        expect(preview.eligible).toBe(true);
        let entered!: () => void, release!: () => void;
        const sending = new Promise<void>((resolve) => (entered = resolve)),
          gate = new Promise<void>((resolve) => (release = resolve));
        vi.mocked(sendCareReminder).mockImplementationOnce(async () => {
          entered();
          await gate;
          return {
            success: true,
            outcome: "accepted",
            provider: "resend",
            id: "simulated-email-1",
          };
        });
        const request = {
          reminderId: task.id,
          channel: "email" as const,
          requestId: randomUUID(),
          previewFingerprint: preview.fingerprint,
        };
        const send = staff.sendOutreach(request);
        await sending;
        let transferFinished = false;
        const transfer = withTenant(f.db, practice!.id, (tx) =>
          tx
            .update(schema.patients)
            .set({ clientId: other!.id })
            .where(eq(schema.patients.id, pet!.id)),
        ).then(() => {
          transferFinished = true;
        });
        await new Promise((resolve) => setTimeout(resolve, 40));
        expect(transferFinished).toBe(false);
        release();
        expect(await send).toMatchObject({ success: true });
        await transfer;
        await expect(staff.sendOutreach(request)).rejects.toMatchObject({
          code: "CONFLICT",
        });
        await f.ownerDb
          .update(schema.patients)
          .set({ clientId: client!.id })
          .where(eq(schema.patients.id, pet!.id));
        // Lost response: same operation, or a new browser operation for the exact
        // same reviewed payload, returns the persisted acceptance without sending.
        expect(await staff.sendOutreach(request)).toMatchObject({
          success: true,
          replayed: true,
        });
        expect(
          await staff.sendOutreach({ ...request, requestId: randomUUID() }),
        ).toMatchObject({ success: true, replayed: true });
        expect(sendCareReminder).toHaveBeenCalledTimes(1);
        await f.ownerDb
          .update(schema.clients)
          .set({ email: "corrected@fictional-care-check.net" })
          .where(eq(schema.clients.id, client!.id));
        const corrected = await staff.previewOutreach({
          reminderId: task.id,
          channel: "email",
        });
        await expect(
          staff.sendOutreach({
            ...request,
            previewFingerprint: corrected.fingerprint,
          }),
        ).rejects.toMatchObject({ code: "CONFLICT" });
        expect(sendCareReminder).toHaveBeenCalledTimes(1);
        const uncertain = await create("Uncertain email");
        const uncertainPreview = await staff.previewOutreach({
          reminderId: uncertain.id,
          channel: "email",
        });
        vi.mocked(sendCareReminder).mockResolvedValueOnce({
          success: false,
          provider: "resend",
          outcome: "outcome_unknown",
          error: "Simulated provider timeout",
        });
        const uncertainRequest = {
          ...request,
          reminderId: uncertain.id,
          previewFingerprint: uncertainPreview.fingerprint,
          requestId: randomUUID(),
        };
        expect(await staff.sendOutreach(uncertainRequest)).toMatchObject({
          success: false,
          outcome: "outcome_unknown",
        });
        expect(
          await staff.sendOutreach({
            ...uncertainRequest,
            requestId: randomUUID(),
          }),
        ).toMatchObject({ success: false, outcome: "outcome_unknown" });
        expect(sendCareReminder).toHaveBeenCalledTimes(2);
        const uncertainRow = (
          await f.ownerDb.select().from(schema.communications)
        ).find((row) => row.careReminderDelivery?.reminderId === uncertain.id)!;
        expect(uncertainRow).toMatchObject({
          status: "pending",
          reminderOutcome: "outcome_unknown",
          careReminderDelivery: {
            recipient: "corrected@fictional-care-check.net",
            previewFingerprint: uncertainPreview.fingerprint,
          },
        });
        // Full SMS path: real reservation, final policy recheck, provider-result
        // projection and usage ledger; only the adapter is simulated.
        const smsTask = await create("SMS payload parity");
        const smsPreview = await staff.previewOutreach({
          reminderId: smsTask.id,
          channel: "sms",
        });
        expect(smsPreview).toMatchObject({ eligible: true });
        expect(smsPreview.content).toMatch(
          /^Fictional Clinic: Reminder for Maple:/,
        );
        expect(smsPreview.content).toMatch(
          /Reply STOP to opt out or HELP for help\.$/,
        );
        const smsRequest = {
          reminderId: smsTask.id,
          channel: "sms" as const,
          requestId: randomUUID(),
          previewFingerprint: smsPreview.fingerprint,
        };
        const smsResult = await staff.sendOutreach(smsRequest);
        expect(smsResult, JSON.stringify(smsResult)).toMatchObject({
          success: true,
        });
        expect(transport).toHaveBeenCalledTimes(1);
        expect(transport.mock.calls[0]![0]).toMatchObject({
          to: client!.phone,
          body: smsPreview.content,
        });
        expect(
          await staff.sendOutreach({ ...smsRequest, requestId: randomUUID() }),
        ).toMatchObject({ success: true, replayed: true });
        expect(transport).toHaveBeenCalledTimes(1);
        const attempts = await f.ownerDb.select().from(schema.smsSendAttempts);
        expect(attempts).toHaveLength(1);
        expect(attempts[0]).toMatchObject({
          source: "care_reminder",
          sourceId: smsTask.id,
          body: smsPreview.content,
        });
        // Change ownership after router review but before the dispatch guard.
        const raceTask = await create("Ownership race SMS");
        const racePreview = await staff.previewOutreach({
          reminderId: raceTask.id,
          channel: "sms",
        });
        const helper = await import("@/lib/care-reminder-preview");
        const original = helper.validateCareReminderSmsDispatch;
        vi.spyOn(
          helper,
          "validateCareReminderSmsDispatch",
        ).mockImplementationOnce(async (db, attempt) => {
          await f.ownerDb
            .update(schema.patients)
            .set({ clientId: other!.id })
            .where(eq(schema.patients.id, pet!.id));
          return original(db, attempt);
        });
        expect(
          await staff.sendOutreach({
            ...smsRequest,
            reminderId: raceTask.id,
            requestId: randomUUID(),
            previewFingerprint: racePreview.fingerprint,
          }),
        ).toMatchObject({ success: false, outcome: "definite_failure" });
        expect(transport).toHaveBeenCalledTimes(1);
        const raceRow = (
          await f.ownerDb.select().from(schema.communications)
        ).find((row) => row.careReminderDelivery?.reminderId === raceTask.id)!;
        expect(raceRow.status).toBe("failed");
        const failedAttempt = (
          await f.ownerDb.select().from(schema.smsSendAttempts)
        ).find((row) => row.sourceId === raceTask.id)!;
        const { resendSmsAttempt } = await import("@/lib/sms-dispatch");
        vi.spyOn(Date, "now").mockReturnValue(Date.now() + 16 * 60 * 1000);
        expect(
          await resendSmsAttempt({
            practiceId: practice!.id,
            attemptId: failedAttempt.id,
            actorUserId: user!.id,
            idempotencyKey: `synthetic-resend:${randomUUID()}`,
          }),
        ).toMatchObject({ success: false, outcome: "definite_failure", error: expect.stringContaining("changed before dispatch") });
        expect(transport).toHaveBeenCalledTimes(1);
        const operatorAttempt = (await f.ownerDb.select().from(schema.smsSendAttempts)).find(row => row.source === "operator_resend")!;
        expect(operatorAttempt).toMatchObject({ resendOfAttemptId: failedAttempt.id, communicationId: raceRow.id });
        const operatorEvents = await f.ownerDb.select().from(schema.smsSendAttemptEvents).where(eq(schema.smsSendAttemptEvents.attemptId, operatorAttempt.id));
        expect(operatorEvents).toEqual(expect.arrayContaining([expect.objectContaining({ kind: "provider_result", outcome: "definite_failure", detail: expect.stringContaining("changed before dispatch") })]));
      } finally {
        vi.restoreAllMocks();
        vi.unstubAllEnvs();
        state.db = null;
        await f.close();
      }
    }, 180000);
  },
);
