import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { activePractice, createFakeTx, PRACTICE_ID } from "./usage-fakes";

const mocks = vi.hoisted(() => ({
  recordMeterEvent: vi.fn(async (_opts: unknown) => true),
  sendUsageWarnings: vi.fn(async (_input: unknown) => undefined),
  alertOps: vi.fn(async (_subject: string, _detail: string) => undefined),
  systemTx: null as unknown,
  withSystem: vi.fn(async (_db: unknown, fn: (tx: unknown) => unknown) =>
    fn(mocks.systemTx),
  ),
}));

vi.mock("@openpims/db/client", () => ({ db: {} }));
vi.mock("@/lib/tenant-db", () => ({ withSystem: mocks.withSystem }));
vi.mock("@/lib/alerts", () => ({ alertOps: mocks.alertOps }));
vi.mock("../usage-warnings", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../usage-warnings")>()),
  sendUsageWarnings: mocks.sendUsageWarnings,
}));
vi.mock("../stripe-meters", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../stripe-meters")>()),
  recordMeterEvent: mocks.recordMeterEvent,
}));

const {
  crossesAbuseThreshold,
  currentPeriodMonth,
  meterIdentifierForUsageRecord,
  practiceUsageSummary,
  recordSmsUsage,
  recordUsageEvent,
} = await import("../usage");

const NOW = new Date("2026-11-20T12:00:00Z");

let fake: ReturnType<typeof createFakeTx>;

beforeEach(() => {
  // Keep the fixed usage rows inside the meter delivery window on every run.
  vi.useFakeTimers({ toFake: ["Date"], now: NOW });
  vi.stubEnv("HOSTED_BILLING_ENABLED", "true");
  fake = createFakeTx();
  mocks.systemTx = fake.tx;
  mocks.recordMeterEvent.mockResolvedValue(true);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.clearAllMocks();
});

/** Queue: practice row, then the period's prior usage. */
function queueEvent(usedBefore: number, practice = activePractice()) {
  fake.selectResults.push([practice], [{ total: usedBefore }]);
}

/** Queue the row the post-commit Stripe delivery locks and reads. */
function queueMeterRow(overrides: Record<string, unknown> = {}) {
  fake.selectResults.push([
    {
      id: "usage-1",
      unit: "scribe_minute",
      overageQuantity: 3,
      occurredAt: NOW,
      stripeMeteredAt: null,
      stripeCustomerId: "cus_123",
      stripeBillingAccount: null,
      recoveryHold: false,
      usageMetersAttachedAt: new Date("2026-11-01T00:00:00Z"),
      ...overrides,
    },
  ]);
}

describe("self-hosted installs", () => {
  it("never touch the ledger or Stripe when hosted billing is off", async () => {
    vi.stubEnv("HOSTED_BILLING_ENABLED", "");
    await expect(
      recordUsageEvent(fake.tx as never, {
        practiceId: PRACTICE_ID,
        feature: "agent",
        sourceKey: "agent:1",
      }),
    ).resolves.toBeNull();
    await expect(
      recordSmsUsage(null, { practiceId: PRACTICE_ID, attemptId: "a1", body: "Hi" }),
    ).resolves.toBeNull();
    expect(fake.select).not.toHaveBeenCalled();
    expect(fake.insertValues).not.toHaveBeenCalled();
    expect(mocks.withSystem).not.toHaveBeenCalled();
    expect(mocks.recordMeterEvent).not.toHaveBeenCalled();
  });
});

describe("recordUsageEvent", () => {
  it("keeps preview AI cost evidence without charging trial or subscription allowances", async () => {
    vi.stubEnv("HOSTED_PREVIEW_ALLOTMENTS_ENABLED", "true");
    queueEvent(0, activePractice({ billingStatus: "none", trialEndsAt: null, stripeSubscriptionId: null, previewEndsAt: new Date(NOW.getTime() + 1000) }));
    await recordUsageEvent(null, { practiceId: PRACTICE_ID, feature: "agent", sourceKey: "preview:1", occurredAt: NOW });
    expect(fake.insertValues).toHaveBeenCalledWith(expect.objectContaining({ quantity: 1, billableQuantity: 0, overageQuantity: 0 }));
    expect(mocks.recordMeterEvent).not.toHaveBeenCalled();
  });

  it("counts included usage against the allowance without calling Stripe", async () => {
    queueEvent(10);
    const recorded = await recordUsageEvent(null, {
      practiceId: PRACTICE_ID,
      feature: "agent",
      sourceKey: "agent:run-1",
      occurredAt: NOW,
    });

    expect(recorded).toMatchObject({
      unit: "ai_action",
      usedBefore: 10,
      usedAfter: 11,
      limit: 300,
      overageQuantity: 0,
    });
    expect(fake.insertValues).toHaveBeenCalledWith(
      expect.objectContaining({
        practiceId: PRACTICE_ID,
        feature: "agent",
        unit: "ai_action",
        kind: "ai_action",
        quantity: 1,
        billableQuantity: 1,
        overageQuantity: 0,
        sourceKey: "agent:run-1",
        occurredAt: NOW,
        periodMonth: "2026-11",
      }),
    );
    // The allowance decision is serialized per practice and unit.
    expect(fake.calls).toEqual(["select", "execute", "select", "insert"]);
    expect(mocks.recordMeterEvent).not.toHaveBeenCalled();
  });

  it("sends only the over-allowance part of an event, with its timestamp", async () => {
    queueEvent(298);
    queueMeterRow({ overageQuantity: 3 });
    const recorded = await recordUsageEvent(null, {
      practiceId: PRACTICE_ID,
      feature: "scribe_audio",
      sourceKey: "recording:r1:300",
      quantity: 5,
      occurredAt: NOW,
    });

    expect(recorded?.overageQuantity).toBe(3);
    expect(fake.insertValues).toHaveBeenCalledWith(
      expect.objectContaining({ billableQuantity: 5, overageQuantity: 3 }),
    );
    expect(mocks.recordMeterEvent).toHaveBeenCalledWith({
      unit: "scribe_minute",
      stripeCustomerId: "cus_123",
      billingAccount: null,
      value: 3,
      identifier: meterIdentifierForUsageRecord("usage-1"),
      occurredAt: NOW,
    });
    expect(fake.updateSet).toHaveBeenCalledWith({
      stripeMeterIdentifier: "usage:usage-1",
      stripeMeteredAt: expect.any(Date),
    });
  });

  it("scales the allowance with billed locations", async () => {
    queueEvent(400, activePractice({ billedLocationQuantity: 2 }));
    const recorded = await recordUsageEvent(null, {
      practiceId: PRACTICE_ID,
      feature: "soap_draft",
      sourceKey: "soap-draft:1",
      occurredAt: NOW,
    });
    expect(recorded).toMatchObject({ limit: 600, overageQuantity: 0 });
    expect(mocks.recordMeterEvent).not.toHaveBeenCalled();
  });

  it("is idempotent: a repeated source key is not counted or sent again", async () => {
    queueEvent(500);
    fake.insertResults.push([]);
    await expect(
      recordUsageEvent(null, {
        practiceId: PRACTICE_ID,
        feature: "sms_out",
        sourceKey: "sms:attempt-1",
        occurredAt: NOW,
      }),
    ).resolves.toBeNull();
    const [conflict] = fake.onConflictDoNothing.mock.calls[0] as [
      { target: Array<{ name: string }> },
    ];
    expect(conflict.target.map((column) => column.name)).toEqual([
      "practice_id",
      "feature",
      "source_key",
    ]);
    expect(mocks.recordMeterEvent).not.toHaveBeenCalled();
    expect(mocks.alertOps).not.toHaveBeenCalled();
  });

  it("never bills overage during a trial (hard caps apply instead)", async () => {
    queueEvent(
      150,
      activePractice({
        billingStatus: "trialing",
        trialEndsAt: new Date("2026-11-25T05:00:00Z"),
      }),
    );
    const recorded = await recordUsageEvent(null, {
      practiceId: PRACTICE_ID,
      feature: "agent",
      sourceKey: "agent:trial",
      occurredAt: NOW,
    });
    expect(recorded).toMatchObject({ trial: true, limit: 100, overageQuantity: 0 });
    expect(mocks.recordMeterEvent).not.toHaveBeenCalled();
  });

  it("writes in the caller's transaction and delivers only after commit", async () => {
    queueEvent(300);
    const effects: Array<() => Promise<void>> = [];
    await recordUsageEvent(
      fake.tx as never,
      {
        practiceId: PRACTICE_ID,
        feature: "agent",
        sourceKey: "agent:in-tx",
        occurredAt: NOW,
      },
      { afterCommit: (effect) => effects.push(() => effect({} as never)) },
    );
    expect(fake.insertValues).toHaveBeenCalledOnce();
    expect(mocks.recordMeterEvent).not.toHaveBeenCalled();
    expect(effects).toHaveLength(1);

    queueMeterRow({ unit: "ai_action", overageQuantity: 1 });
    await effects[0]!();
    expect(mocks.recordMeterEvent).toHaveBeenCalledWith(
      expect.objectContaining({ unit: "ai_action", value: 1 }),
    );
  });

  it("surfaces write failures to the caller instead of dropping usage", async () => {
    queueEvent(0);
    fake.insertValues.mockImplementationOnce(() => {
      throw new Error("insert failed");
    });
    await expect(
      recordUsageEvent(fake.tx as never, {
        practiceId: PRACTICE_ID,
        feature: "scribe_audio",
        sourceKey: "recording:r1:60",
      }),
    ).rejects.toThrow("insert failed");
  });

  it("keeps the ledger but holds Stripe and ops delivery during recovery", async () => {
    queueEvent(2999, activePractice({ recoveryHold: true }));
    await recordUsageEvent(null, {
      practiceId: PRACTICE_ID,
      feature: "agent",
      sourceKey: "agent:held",
      occurredAt: NOW,
    });
    expect(fake.insertValues).toHaveBeenCalledOnce();
    expect(mocks.recordMeterEvent).not.toHaveBeenCalled();
    expect(mocks.alertOps).not.toHaveBeenCalled();
  });

  it("meters texts by segment and keys them by send attempt", async () => {
    queueEvent(0);
    await recordSmsUsage(null, {
      practiceId: PRACTICE_ID,
      attemptId: "attempt-9",
      body: "x".repeat(170),
      occurredAt: NOW,
    });
    expect(fake.insertValues).toHaveBeenCalledWith(
      expect.objectContaining({
        feature: "sms_out",
        unit: "text_segment",
        sourceKey: "sms:attempt-9",
        quantity: 2,
        billableQuantity: 2,
        estimatedCostMicros: 24000,
      }),
    );
  });
});

describe("usage warnings", () => {
  it("warns clinic admins once when an event crosses 80% of the allowance", async () => {
    queueEvent(239);
    await recordUsageEvent(null, {
      practiceId: PRACTICE_ID,
      feature: "agent",
      sourceKey: "agent:eighty",
      occurredAt: NOW,
    });
    expect(mocks.sendUsageWarnings).toHaveBeenCalledWith({
      practiceId: PRACTICE_ID,
      unit: "ai_action",
      level: 80,
      used: 240,
      limit: 300,
      trial: false,
      period: expect.objectContaining({ start: new Date("2026-11-03T15:00:00Z") }),
    });

    queueEvent(240);
    await recordUsageEvent(null, {
      practiceId: PRACTICE_ID,
      feature: "agent",
      sourceKey: "agent:eighty-one",
      occurredAt: NOW,
    });
    expect(mocks.sendUsageWarnings).toHaveBeenCalledTimes(1);
  });

  it("stays quiet about an allowance while overage is not charged yet", async () => {
    // The subscription does not carry the overage prices: nothing is billed
    // above the allowance, so no one is told an invoice will grow.
    const notCharged = activePractice({ usageMetersAttachedAt: null });
    queueEvent(239, notCharged);
    const eighty = await recordUsageEvent(null, {
      practiceId: PRACTICE_ID,
      feature: "agent",
      sourceKey: "agent:quiet-eighty",
      occurredAt: NOW,
    });
    queueEvent(299, notCharged);
    await recordUsageEvent(null, {
      practiceId: PRACTICE_ID,
      feature: "agent",
      sourceKey: "agent:quiet-hundred",
      occurredAt: NOW,
    });

    expect(eighty).toMatchObject({ usedAfter: 240, overageBilled: false });
    expect(mocks.sendUsageWarnings).not.toHaveBeenCalled();
  });

  it("still warns about a trial limit, which stops usage either way", async () => {
    queueEvent(
      79,
      activePractice({
        billingStatus: "trialing",
        trialEndsAt: new Date("2026-11-25T05:00:00Z"),
        usageMetersAttachedAt: null,
      }),
    );
    await recordUsageEvent(null, {
      practiceId: PRACTICE_ID,
      feature: "agent",
      sourceKey: "agent:trial-eighty",
      occurredAt: NOW,
    });
    expect(mocks.sendUsageWarnings).toHaveBeenCalledWith(
      expect.objectContaining({ level: 80, trial: true, limit: 100 }),
    );
  });
});

describe("abuse alert", () => {
  it("scales the threshold with billed locations and fires once", () => {
    expect(crossesAbuseThreshold("ai_action", 1, 2999, 3000)).toBe(true);
    expect(crossesAbuseThreshold("ai_action", 1, 3000, 3001)).toBe(false);
    expect(crossesAbuseThreshold("ai_action", 2, 2999, 3000)).toBe(false);
    expect(crossesAbuseThreshold("ai_action", 2, 5999, 6000)).toBe(true);
  });

  it("alerts ops when an event crosses it", async () => {
    queueEvent(2999);
    queueMeterRow({ unit: "ai_action", overageQuantity: 1 });
    await recordUsageEvent(null, {
      practiceId: PRACTICE_ID,
      feature: "agent",
      sourceKey: "agent:spike",
      occurredAt: NOW,
    });
    expect(mocks.alertOps).toHaveBeenCalledWith(
      "usage spike: ai_action",
      expect.stringContaining("crossed 3000 ai_action (1 location(s))"),
    );
  });
});

describe("practiceUsageSummary", () => {
  it("reports each unit's period usage, allowance and projected overage", async () => {
    fake.selectResults.push(
      [activePractice({ billedLocationQuantity: 2 })],
      [
        { unit: "ai_action", total: 650 },
        { unit: "text_segment", total: 100 },
      ],
    );
    const summary = await practiceUsageSummary(fake.tx as never, PRACTICE_ID, {
      now: NOW,
    });
    expect(summary?.period).toEqual({
      start: new Date("2026-11-03T15:00:00Z"),
      end: new Date("2026-12-03T15:00:00Z"),
      source: "subscription",
    });
    const ai = summary!.units.find((unit) => unit.unit === "ai_action")!;
    expect(ai).toMatchObject({
      used: 650,
      limit: 600,
      overageUnits: 50,
      overageUsd: 4,
      warning: 100,
    });
    expect(ai.projectedOverageUnits).toBeGreaterThan(50);
    expect(summary!.units.find((unit) => unit.unit === "scribe_minute")).toMatchObject({
      used: 0,
      limit: 600,
      overageUsd: 0,
    });
    expect(summary!.overageBilled).toBe(true);
  });

  it("reports usage without overage or warnings while overage is not charged", async () => {
    fake.selectResults.push(
      [activePractice({ billedLocationQuantity: 2, usageMetersAttachedAt: null })],
      [{ unit: "ai_action", total: 650 }],
    );
    const summary = await practiceUsageSummary(fake.tx as never, PRACTICE_ID, {
      now: NOW,
    });
    expect(summary!.overageBilled).toBe(false);
    expect(summary!.units.find((unit) => unit.unit === "ai_action")).toMatchObject({
      used: 650,
      limit: 600,
      overageUnits: 0,
      overageUsd: 0,
      projectedOverageUnits: 0,
      projectedOverageUsd: 0,
      warning: 0,
    });
  });

  it("keeps trial warnings whether or not overage is charged", async () => {
    fake.selectResults.push(
      [
        activePractice({
          billingStatus: "trialing",
          trialEndsAt: new Date("2026-11-25T05:00:00Z"),
          usageMetersAttachedAt: null,
        }),
      ],
      [{ unit: "ai_action", total: 100 }],
    );
    const summary = await practiceUsageSummary(fake.tx as never, PRACTICE_ID, {
      now: NOW,
    });
    expect(summary!.units.find((unit) => unit.unit === "ai_action")).toMatchObject({
      trial: true,
      limit: 100,
      warning: 100,
    });
  });
});

describe("ledger invariants", () => {
  const source = readFileSync(new URL("../usage.ts", import.meta.url), "utf8");

  it("keeps the UTC month on every row for exports", () => {
    expect(currentPeriodMonth(new Date("2026-01-31T23:59:59Z"))).toBe("2026-01");
  });

  it("locks the usage row so delivery and reconciliation never both send it", () => {
    expect(source).toContain('.for("update", { of: usageRecords, skipLocked: true })');
    expect(source).toContain("pg_advisory_xact_lock");
  });
});
