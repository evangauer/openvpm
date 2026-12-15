import { randomUUID } from "node:crypto";
import { funnelEvents } from "@openpims/db";
import { computeJourneyFunnel } from "@/lib/admin/journey-funnel";
import { describe, expect, it, vi } from "vitest";
import { disposableClinic } from "./helpers/disposable-clinic";
import { runCollectionRegression } from "./helpers/collection-regression";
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
      const { settingsRouter } = await import("../routers/settings");
      expect(
        await settingsRouter.createCaller(clinic.context()).firstVisit({}),
      ).toEqual({ kind: "booked" });
      const foreign = settingsRouter.createCaller(
        clinic.context(clinic.foreignDoctor),
      );
      expect(
        await foreign.firstVisit({
          pair: {
            patientId: clinic.patient.id,
            clientId: clinic.client.id,
          },
        }),
      ).toEqual({ kind: "schedule", patient: null });
      await runCollectionRegression(clinic);
    } finally {
      process.env.DATABASE_URL = originalUrl;
      await fixture.close();
    }
  }, 240_000);

  it("counts signup routes once per visitor without treating submissions as registrations", async () => {
    const fixture = await disposableClinic();
    try {
      const builder = randomUUID();
      const register = randomUUID();
      const older = randomUUID();
      await fixture.ownerDb.insert(funnelEvents).values([
        { anonymousId: builder, eventName: "build_scene_viewed" },
        { anonymousId: builder, eventName: "build_gate_submitted" },
        {
          anonymousId: builder,
          eventName: "signup_submitted",
          metadata: { placement: "builder" },
        },
        { anonymousId: builder, eventName: "build_gate_submitted" },
        { anonymousId: register, eventName: "signup_land" },
        { anonymousId: register, eventName: "signup_account_viewed" },
        {
          anonymousId: register,
          eventName: "signup_submitted",
          metadata: { placement: "register" },
        },
        { anonymousId: older, eventName: "visit" },
        { anonymousId: older, eventName: "signup_submitted" },
      ]);
      const report = await computeJourneyFunnel(fixture.db, 30);
      expect(report.totals).toMatchObject({
        visitors: 3,
        signupAccountViewed: 1,
        builderViewed: 1,
        builderSubmitted: 1,
        registerSubmitted: 1,
        signupSubmitted: 3,
        registrations: 0,
        signupSubmitRate: 1,
        signupSuccessRate: 0,
      });
    } finally {
      await fixture.close();
    }
  }, 240_000);
});
