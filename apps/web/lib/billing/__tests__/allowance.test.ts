import { describe, expect, it } from "vitest";
import {
  addMonthsAnchored,
  billedLocations,
  monthlyWindowContaining,
  overageForEvent,
  overageUnits,
  overageUsd,
  projectedOverageUnits,
  resolveUsagePeriod,
  unitAllowance,
  usageWarningLevel,
  type PracticeUsageState,
} from "../allowance";

const at = (iso: string) => new Date(iso);

function paid(overrides: Partial<PracticeUsageState> = {}): PracticeUsageState {
  return {
    tier: "cloud",
    billingStatus: "active",
    trialEndsAt: null,
    billingCadence: "month",
    billingPeriodStart: at("2026-11-03T15:00:00Z"),
    billingPeriodEnd: at("2026-12-03T15:00:00Z"),
    usagePeriodStart: at("2026-11-03T15:00:00Z"),
    usagePeriodEnd: at("2026-12-03T15:00:00Z"),
    billedLocationQuantity: 1,
    ...overrides,
  };
}

describe("allowance scaling", () => {
  it("includes the per-location allowance times billed locations", () => {
    const now = at("2026-11-10T00:00:00Z");
    expect(unitAllowance("ai_action", paid(), { at: now })).toMatchObject({
      limit: 300,
      trial: false,
      locations: 1,
      overagePriceUsd: 0.08,
    });
    const three = paid({ billedLocationQuantity: 3 });
    expect(unitAllowance("ai_action", three, { at: now })?.limit).toBe(900);
    expect(unitAllowance("scribe_minute", three, { at: now })?.limit).toBe(900);
    expect(unitAllowance("text_segment", three, { at: now })?.limit).toBe(3000);
  });

  it("falls back to the counted locations, and never below one", () => {
    expect(billedLocations({ billedLocationQuantity: null }, 4)).toBe(4);
    expect(billedLocations({ billedLocationQuantity: 0 }, 0)).toBe(1);
    expect(billedLocations({ billedLocationQuantity: 2 }, 9)).toBe(2);
  });

  it("has no metered usage on custom or lapsed plans", () => {
    const now = at("2026-11-10T00:00:00Z");
    expect(unitAllowance("ai_action", paid({ tier: "enterprise" }), { at: now })).toBeNull();
    expect(unitAllowance("ai_action", paid({ tier: "free" }), { at: now })).toBeNull();
  });

  it("caps a trial per clinic instead of scaling, with texting unavailable", () => {
    const trial = paid({
      billingStatus: "trialing",
      trialEndsAt: at("2026-11-17T05:00:00Z"),
      billedLocationQuantity: 5,
    });
    const now = at("2026-11-10T00:00:00Z");
    expect(unitAllowance("ai_action", trial, { at: now })).toMatchObject({
      limit: 100,
      trial: true,
      overagePriceUsd: 0,
    });
    expect(unitAllowance("scribe_minute", trial, { at: now })?.limit).toBe(300);
    expect(unitAllowance("text_segment", trial, { at: now })?.limit).toBe(0);
  });
});

describe("overage split", () => {
  it("charges only the part of an event above the allowance", () => {
    expect(overageForEvent(0, 1, 300)).toBe(0);
    expect(overageForEvent(299, 1, 300)).toBe(0);
    expect(overageForEvent(300, 1, 300)).toBe(1);
    // A 5-minute stretch that crosses the line: 3 of 5 are overage.
    expect(overageForEvent(298, 5, 300)).toBe(3);
    expect(overageForEvent(400, 2, 300)).toBe(2);
  });

  it("sums to exactly max(0, total − allowance) in any order", () => {
    const events = [120, 5, 90, 60, 40, 1, 33];
    let used = 0;
    let overage = 0;
    for (const quantity of events) {
      overage += overageForEvent(used, quantity, 300);
      used += quantity;
    }
    expect(overage).toBe(overageUnits(used, 300));
    expect(overage).toBe(49);
  });

  it("prices overage in whole cents", () => {
    expect(overageUsd("ai_action", 49)).toBe(3.92);
    expect(overageUsd("scribe_minute", 125)).toBe(3.75);
    expect(overageUsd("text_segment", 3)).toBe(0.12);
    expect(overageUsd("ai_action", 0)).toBe(0);
  });

  it("projects period-end overage from the pace so far", () => {
    const period = {
      start: at("2026-11-01T00:00:00Z"),
      end: at("2026-12-01T00:00:00Z"),
    };
    // 200 actions in the first 10 of 30 days → 600 by the end → 300 over.
    expect(projectedOverageUnits(200, 300, period, at("2026-11-11T00:00:00Z"))).toBe(300);
    // Never less than what has already accrued.
    expect(projectedOverageUnits(350, 300, period, at("2026-11-30T23:00:00Z"))).toBeGreaterThanOrEqual(50);
    // Too early to extrapolate: only accrued overage.
    expect(projectedOverageUnits(10, 300, period, at("2026-11-01T02:00:00Z"))).toBe(0);
  });

  it("warns at 80% and 100% of the limit", () => {
    expect(usageWarningLevel(239, 300)).toBe(0);
    expect(usageWarningLevel(240, 300)).toBe(80);
    expect(usageWarningLevel(300, 300)).toBe(100);
    expect(usageWarningLevel(5, 0)).toBe(0);
  });
});

describe("usage periods", () => {
  it("advances a billing anchor by calendar months, clamping like Stripe", () => {
    const jan31 = at("2027-01-31T12:00:00Z");
    expect(addMonthsAnchored(jan31, 1).toISOString()).toBe("2027-02-28T12:00:00.000Z");
    expect(addMonthsAnchored(jan31, 2).toISOString()).toBe("2027-03-31T12:00:00.000Z");
    expect(addMonthsAnchored(jan31, -2).toISOString()).toBe("2026-11-30T12:00:00.000Z");
  });

  it("finds the monthly window on the anchor's grid", () => {
    const anchor = at("2026-03-15T09:30:00Z");
    expect(monthlyWindowContaining(anchor, at("2026-11-15T09:29:59Z"))).toEqual({
      start: at("2026-10-15T09:30:00Z"),
      end: at("2026-11-15T09:30:00Z"),
    });
    expect(monthlyWindowContaining(anchor, at("2026-11-15T09:30:00Z"))).toEqual({
      start: at("2026-11-15T09:30:00Z"),
      end: at("2026-12-15T09:30:00Z"),
    });
  });

  it("uses the stored subscription usage period, end exclusive", () => {
    const state = paid();
    expect(resolveUsagePeriod(state, at("2026-11-03T15:00:00Z"))).toEqual({
      start: at("2026-11-03T15:00:00Z"),
      end: at("2026-12-03T15:00:00Z"),
      source: "subscription",
    });
    // The last millisecond still counts in this period; the boundary does not.
    expect(resolveUsagePeriod(state, at("2026-12-03T14:59:59.999Z")).source).toBe(
      "subscription",
    );
    expect(resolveUsagePeriod(state, at("2026-12-03T15:00:00Z"))).toEqual({
      start: at("2026-12-03T15:00:00Z"),
      end: at("2027-01-03T15:00:00Z"),
      source: "derived",
    });
  });

  it("gives annual subscriptions monthly usage periods from the annual anchor", () => {
    const annual = paid({
      billingCadence: "year",
      billingPeriodStart: at("2026-02-10T00:00:00Z"),
      billingPeriodEnd: at("2027-02-10T00:00:00Z"),
      usagePeriodStart: null,
      usagePeriodEnd: null,
    });
    expect(resolveUsagePeriod(annual, at("2026-11-20T00:00:00Z"))).toEqual({
      start: at("2026-11-10T00:00:00Z"),
      end: at("2026-12-10T00:00:00Z"),
      source: "derived",
    });
  });

  it("covers the whole trial, then hands over to months from the trial end", () => {
    const trialEnd = at("2026-11-17T05:00:00Z");
    const trial = paid({
      billingStatus: "trialing",
      trialEndsAt: trialEnd,
      usagePeriodStart: at("2026-11-03T16:20:00Z"),
      usagePeriodEnd: trialEnd,
    });
    expect(resolveUsagePeriod(trial, at("2026-11-10T00:00:00Z"))).toEqual({
      start: at("2026-11-03T16:20:00Z"),
      end: trialEnd,
      source: "trial",
    });
    // Converted, before the renewal webhook updated the stored period.
    const converted = { ...trial, billingStatus: "active" };
    expect(resolveUsagePeriod(converted, at("2026-11-20T00:00:00Z"))).toEqual({
      start: trialEnd,
      end: at("2026-12-17T05:00:00Z"),
      source: "derived",
    });
  });

  it("assumes a trial started TRIAL_DAYS before it ends when nothing is stored", () => {
    const trial = paid({
      billingStatus: "trialing",
      trialEndsAt: at("2026-11-17T05:00:00Z"),
      usagePeriodStart: null,
      usagePeriodEnd: null,
    });
    expect(resolveUsagePeriod(trial, at("2026-11-10T00:00:00Z")).start).toEqual(
      at("2026-11-03T05:00:00Z"),
    );
  });

  it("uses the UTC calendar month before any subscription exists", () => {
    const none = paid({
      billingStatus: "none",
      billingCadence: null,
      billingPeriodStart: null,
      billingPeriodEnd: null,
      usagePeriodStart: null,
      usagePeriodEnd: null,
    });
    expect(resolveUsagePeriod(none, at("2026-11-29T23:59:59Z"))).toEqual({
      start: at("2026-11-01T00:00:00Z"),
      end: at("2026-12-01T00:00:00Z"),
      source: "calendar",
    });
  });
});
