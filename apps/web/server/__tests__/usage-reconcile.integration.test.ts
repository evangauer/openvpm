import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { eq } from "drizzle-orm";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  practices,
  smsSendAttemptEvents,
  smsSendAttempts,
  usageRecords,
} from "@openpims/db";
import { db } from "@openpims/db/client";

// The unit tests mock the database, so they cannot notice a query that
// PostgreSQL or its driver refuses. This runs the hourly job on real rows.
const integration =
  process.env.USAGE_RECONCILE_DB_INTEGRATION === "1"
    ? describe.sequential
    : describe.skip;

const mocks = vi.hoisted(() => ({
  recordMeterEvent: vi.fn(async (_event: unknown) => true),
}));
vi.mock("@/lib/billing/stripe-meters", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/billing/stripe-meters")>()),
  recordMeterEvent: mocks.recordMeterEvent,
}));

const MINUTE = 60 * 1000;
const DAY = 24 * 60 * MINUTE;

integration("hourly usage reconciliation (PostgreSQL)", () => {
  const name = "openpims_usage_" + randomUUID().replaceAll("-", "");
  const practiceId = randomUUID();
  const now = Date.now();
  let admin: ReturnType<typeof postgres>;

  beforeAll(async () => {
    const url = new URL(process.env.DATABASE_URL!);
    if (!["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)) {
      throw new Error("This fixture requires a local database");
    }
    admin = postgres(url.toString(), { max: 1 });
    url.pathname = "/" + name;
    url.search = "";
    await admin.unsafe('create database "' + name + '"');
    execFileSync("pnpm", ["--filter", "@openpims/db", "db:migrate"], {
      cwd: resolve(process.cwd(), "../.."),
      env: { ...process.env, DATABASE_URL: url.toString() },
      stdio: "pipe",
    });
    // The job uses the app's own connection, so point that at the new database.
    vi.stubEnv("DATABASE_URL", url.toString());
    vi.stubEnv("HOSTED_BILLING_ENABLED", "true");
    await db.insert(practices).values({
      id: practiceId,
      name: "Synthetic texting clinic",
      subscriptionTier: "cloud",
      billingStatus: "active",
      stripeCustomerId: "cus_synthetic",
      usagePeriodStart: new Date(now - 10 * DAY),
      usagePeriodEnd: new Date(now + 20 * DAY),
      billedLocationQuantity: 1,
      usageMetersAttachedAt: new Date(now - 60 * DAY),
    });
  }, 180_000);

  afterAll(async () => {
    await db.$client.end({ timeout: 5 });
    vi.unstubAllEnvs();
    await admin.unsafe('drop database if exists "' + name + '" with (force)');
    await admin.end({ timeout: 5 });
  });

  /** A text the provider accepted `age` ago. */
  async function acceptedText(label: string, age: number) {
    const at = new Date(now - age);
    const body = `Synthetic ${label} text`;
    const [attempt] = await db
      .insert(smsSendAttempts)
      .values({
        practiceId,
        createdAt: at,
        source: "synthetic_test",
        sourceId: label,
        idempotencyKey: label,
        destinationE164: "+15555550100",
        registeredDisplayName: "Synthetic texting clinic",
        body,
        bodySha256: createHash("sha256").update(body).digest("hex"),
        provider: "telnyx",
        senderE164: "+15555550101",
      })
      .returning({ id: smsSendAttempts.id });
    await db.insert(smsSendAttemptEvents).values({
      practiceId,
      createdAt: at,
      attemptId: attempt!.id,
      kind: "provider_result",
      outcome: "accepted",
      providerMessageId: `synthetic-${label}`,
      eventKey: `synthetic-${label}`,
    });
    return { id: attempt!.id, at };
  }

  it("counts and charges a text whose usage was lost, once", async () => {
    const counted = await acceptedText("counted", 45 * DAY);
    await db.insert(usageRecords).values([
      {
        practiceId,
        kind: "text_segment",
        quantity: 1,
        periodMonth: counted.at.toISOString().slice(0, 7),
        feature: "sms_out",
        unit: "text_segment",
        billableQuantity: 1,
        sourceKey: `sms:${counted.id}`,
        occurredAt: counted.at,
      },
      {
        // Puts the clinic past its allowance, so the next text is overage.
        practiceId,
        kind: "text_segment",
        quantity: 1_000_000,
        periodMonth: new Date(now).toISOString().slice(0, 7),
        feature: "sms_out",
        unit: "text_segment",
        billableQuantity: 1_000_000,
        sourceKey: "synthetic-allowance",
        occurredAt: new Date(now - DAY),
      },
    ]);
    await acceptedText("too-old-to-charge", 40 * DAY);
    const lost = await acceptedText("lost", 120 * MINUTE);
    await acceptedText("still-being-recorded", MINUTE);

    const { reconcileUnmeteredUsage } = await import("@/lib/billing/usage");
    await expect(reconcileUnmeteredUsage()).resolves.toMatchObject({
      smsRecovered: 1,
    });

    const [recovered] = await db
      .select()
      .from(usageRecords)
      .where(eq(usageRecords.sourceKey, `sms:${lost.id}`));
    expect(recovered).toMatchObject({
      practiceId,
      feature: "sms_out",
      occurredAt: lost.at,
      overageQuantity: 1,
      stripeMeteredAt: expect.any(Date),
    });
    expect(mocks.recordMeterEvent).toHaveBeenCalledTimes(1);
    expect(mocks.recordMeterEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        stripeCustomerId: "cus_synthetic",
        value: 1,
        occurredAt: lost.at,
      }),
    );

    await expect(reconcileUnmeteredUsage()).resolves.toEqual({
      attempted: 0,
      metered: 0,
      skipped: 0,
      smsRecovered: 0,
    });
    expect(mocks.recordMeterEvent).toHaveBeenCalledTimes(1);
  });
});
