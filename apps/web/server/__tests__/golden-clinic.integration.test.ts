import { describe, expect, it, vi } from "vitest";
import { webhooks } from "@openpims/db";
import { disposableClinic } from "./helpers/disposable-clinic";
import { runCollectionRegression } from "./helpers/collection-regression";
import { runSoapAuditRegression } from "./helpers/soap-audit-regression";
import { runPublicRecoveryRegression } from "./helpers/public-recovery-regression";
import { runGoldenClinic } from "./helpers/golden-clinic";

// Provider delivery is deliberately outside this database workflow contract.
vi.mock("@/lib/webhook-dispatcher", () => ({ dispatchWebhookEvent: vi.fn() }));

const integration =
  process.env.GOLDEN_CLINIC_DB_INTEGRATION === "1" ? describe : describe.skip;
integration("Golden clinic workflow on disposable PostgreSQL", () => {
  it("completes a visit through protected routers and preserves tenant, signing and billing boundaries", async () => {
    const fixture = await disposableClinic();
    const originalUrl = process.env.DATABASE_URL;
    process.env.DATABASE_URL = fixture.appUrl;
    try {
      const clinic = await runGoldenClinic(fixture);
      await runCollectionRegression(clinic);
      await runSoapAuditRegression(fixture, clinic);

      // Legacy destinations must stay manageable without a DNS or HTTP call.
      const { webhooksRouter } = await import("../routers/webhooks");
      const admin = webhooksRouter.createCaller(clinic.context());
      const other = webhooksRouter.createCaller(clinic.context(clinic.foreignDoctor));
      const [legacy] = await fixture.ownerDb
        .insert(webhooks)
        .values({
          practiceId: clinic.practice.id,
          url: "http://localhost/old",
          events: ["appointment.created"],
          secret: "synthetic-webhook-placeholder",
          active: true,
        })
        .returning({ id: webhooks.id });
      await expect(other.toggle(legacy!)).rejects.toMatchObject({ code: "NOT_FOUND" });
      await expect(admin.toggle(legacy!)).resolves.toMatchObject({ active: false });
      await expect(admin.toggle(legacy!)).rejects.toMatchObject({ code: "BAD_REQUEST" });
      expect((await admin.list()).find((row) => row.id === legacy!.id)?.active).toBe(false);
      await expect(admin.delete(legacy!)).resolves.toEqual({ success: true });

      await runPublicRecoveryRegression(fixture, clinic);
    } finally {
      process.env.DATABASE_URL = originalUrl;
      await fixture.close();
    }
  }, 240_000);
});
