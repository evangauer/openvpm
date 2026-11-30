import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createFakeTx } from "./usage-fakes";

const USAGE_SOURCE = readFileSync(new URL("../usage.ts", import.meta.url), "utf8");

const mocks = vi.hoisted(() => ({
  recordMeterEvent: vi.fn(async (_opts: unknown) => true),
  sendUsageWarnings: vi.fn(async (_input: unknown) => undefined),
  systemTx: null as unknown,
  withSystem: vi.fn(async (_db: unknown, fn: (tx: unknown) => unknown) =>
    fn(mocks.systemTx),
  ),
}));

vi.mock("@openpims/db/client", () => ({ db: {} }));
vi.mock("@/lib/tenant-db", () => ({ withSystem: mocks.withSystem }));
vi.mock("@/lib/alerts", () => ({ alertOps: vi.fn() }));
vi.mock("../usage-warnings", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../usage-warnings")>()),
  sendUsageWarnings: mocks.sendUsageWarnings,
}));
vi.mock("../stripe-meters", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../stripe-meters")>()),
  recordMeterEvent: mocks.recordMeterEvent,
}));

const { meterEligibility, reconcileUnmeteredUsage } = await import("../usage");

let fake: ReturnType<typeof createFakeTx>;

beforeEach(() => {
  vi.stubEnv("HOSTED_BILLING_ENABLED", "true");
  fake = createFakeTx();
  mocks.systemTx = fake.tx;
  mocks.recordMeterEvent.mockResolvedValue(true);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.clearAllMocks();
});

const NOW = new Date("2026-11-20T12:00:00Z");

function pendingRow(id: string, overrides: Record<string, unknown> = {}) {
  return {
    id,
    unit: "ai_action",
    overageQuantity: 2,
    occurredAt: new Date(Date.now() - 60 * 60 * 1000),
    stripeMeteredAt: null,
    stripeCustomerId: "cus_123",
    stripeBillingAccount: null,
    recoveryHold: false,
    usageMetersAttachedAt: new Date(Date.now() - 10 * 24 * 60 * 60 * 1000),
    ...overrides,
  };
}

describe("meterEligibility", () => {
  const base = {
    overageQuantity: 2,
    stripeMeteredAt: null,
    occurredAt: new Date("2026-11-20T10:00:00Z"),
    stripeCustomerId: "cus_123",
    recoveryHold: false,
    usageMetersAttachedAt: new Date("2026-11-01T00:00:00Z"),
  };

  it("sends only unsent overage Stripe can still bill", () => {
    expect(meterEligibility(base, NOW)).toBe("send");
    expect(meterEligibility({ ...base, stripeMeteredAt: NOW }, NOW)).toBe("already_sent");
    expect(meterEligibility({ ...base, overageQuantity: 0 }, NOW)).toBe("no_overage");
    expect(meterEligibility({ ...base, stripeCustomerId: null }, NOW)).toBe("no_customer");
    expect(meterEligibility({ ...base, recoveryHold: true }, NOW)).toBe("held");
    expect(meterEligibility({ ...base, usageMetersAttachedAt: null }, NOW)).toBe(
      "meters_not_attached",
    );
    expect(
      meterEligibility(
        { ...base, occurredAt: new Date("2026-10-31T23:00:00Z") },
        NOW,
      ),
    ).toBe("before_meters_attached");
    expect(
      meterEligibility(
        {
          ...base,
          usageMetersAttachedAt: new Date("2026-09-01T00:00:00Z"),
          occurredAt: new Date("2026-10-10T00:00:00Z"),
        },
        NOW,
      ),
    ).toBe("too_old");
  });
});

describe("reconcileUnmeteredUsage", () => {
  it("does nothing on self-host", async () => {
    vi.stubEnv("HOSTED_BILLING_ENABLED", "");
    await expect(reconcileUnmeteredUsage()).resolves.toEqual({
      attempted: 0,
      metered: 0,
      skipped: 0,
      smsRecovered: 0,
    });
    expect(mocks.withSystem).not.toHaveBeenCalled();
    expect(mocks.recordMeterEvent).not.toHaveBeenCalled();
  });

  it("recovers missing text usage, then sends each queued overage row", async () => {
    // Missing-SMS sweep finds nothing; then two pending rows.
    fake.executeResults.push([]);
    fake.selectResults.push(
      [{ id: "u1" }, { id: "u2" }],
      [pendingRow("u1")],
      [pendingRow("u2", { unit: "text_segment", overageQuantity: 5 })],
    );

    await expect(reconcileUnmeteredUsage({ limit: 2 })).resolves.toEqual({
      attempted: 2,
      metered: 2,
      skipped: 0,
      smsRecovered: 0,
    });
    expect(mocks.recordMeterEvent).toHaveBeenNthCalledWith(1, {
      unit: "ai_action",
      stripeCustomerId: "cus_123",
      billingAccount: null,
      value: 2,
      identifier: "usage:u1",
      occurredAt: expect.any(Date),
    });
    expect(mocks.recordMeterEvent).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ unit: "text_segment", value: 5, identifier: "usage:u2" }),
    );
    expect(USAGE_SOURCE).toContain("isNotNull(practices.usageMetersAttachedAt)");
    expect(USAGE_SOURCE).toContain("${usageRecords.overageQuantity} > 0");
  });

  it("is idempotent: a row already sent is skipped without calling Stripe", async () => {
    fake.executeResults.push([]);
    fake.selectResults.push([{ id: "u1" }], [pendingRow("u1")]);
    await reconcileUnmeteredUsage();

    // Second run: the same row is now marked sent (or locked by a worker).
    fake.executeResults.push([]);
    fake.selectResults.push(
      [{ id: "u1" }],
      [pendingRow("u1", { stripeMeteredAt: new Date() })],
    );
    await expect(reconcileUnmeteredUsage()).resolves.toMatchObject({
      attempted: 1,
      metered: 0,
      skipped: 1,
    });
    expect(mocks.recordMeterEvent).toHaveBeenCalledTimes(1);
  });

  it("leaves Stripe failures retryable instead of counting them as skipped", async () => {
    mocks.recordMeterEvent.mockResolvedValueOnce(false);
    fake.executeResults.push([]);
    fake.selectResults.push([{ id: "u1" }], [pendingRow("u1")]);

    await expect(reconcileUnmeteredUsage({ limit: 1 })).resolves.toEqual({
      attempted: 1,
      metered: 0,
      skipped: 0,
      smsRecovered: 0,
    });
    expect(fake.updateSet).not.toHaveBeenCalled();
  });

  it("writes missing usage for accepted texts before sending overage", async () => {
    fake.executeResults.push([
      {
        attemptId: "attempt-1",
        practiceId: "practice-1",
        body: "Reminder. Reply STOP to opt out or HELP for help.",
        acceptedAt: "2026-11-20T10:00:00Z",
      },
    ]);
    // recordSmsUsage → practice row, prior usage; then no pending overage.
    fake.selectResults.push(
      [
        {
          id: "practice-1",
          tier: "cloud",
          billingStatus: "active",
          trialEndsAt: null,
          billingCadence: "month",
          billingPeriodStart: null,
          billingPeriodEnd: null,
          usagePeriodStart: null,
          usagePeriodEnd: null,
          billedLocationQuantity: 1,
          recoveryHold: false,
        },
      ],
      [{ total: 0 }],
      [],
    );

    await expect(reconcileUnmeteredUsage()).resolves.toMatchObject({
      attempted: 0,
      smsRecovered: 1,
    });
    expect(fake.insertValues).toHaveBeenCalledWith(
      expect.objectContaining({
        feature: "sms_out",
        sourceKey: "sms:attempt-1",
        occurredAt: new Date("2026-11-20T10:00:00Z"),
      }),
    );
    // Only texts sent since attempt-keyed metering began are recovered, so
    // texts the earlier per-message ledger counted are never counted twice.
    expect(USAGE_SOURCE).toContain("ledger.source_key like 'sms:%'");
  });
});
