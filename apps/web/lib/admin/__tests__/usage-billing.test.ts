import { describe, expect, it } from "vitest";
import { buildUsageBillingReport } from "../usage-billing";

describe("operator usage billing report", () => {
  it("prices overage, splits monthly and annual, and compares cost with revenue", () => {
    const report = buildUsageBillingReport({
      asOf: new Date("2026-11-29T00:00:00Z"),
      windowDays: 30,
      unitRows: [
        { unit: "ai_action", cadence: "month", billable: "900", overage: "100", costMicros: "22500000", unknownCost: 2, events: 900 },
        { unit: "ai_action", cadence: "year", billable: 400, overage: 50, costMicros: 10000000, unknownCost: 0, events: 400 },
        { unit: "text_segment", cadence: "month", billable: 1500, overage: 500, costMicros: 18000000, unknownCost: 0, events: 1200 },
      ],
      queue: {
        pendingRows: 3,
        pendingUnits: "12",
        beforeAttachedRows: 1,
        tooOldRows: 0,
        heldRows: 0,
        noCustomerRows: 0,
        sentInWindow: 40,
      },
      subscriptionRows: [
        { cadence: "month", trialing: false, practices: 2, locations: 3 },
        { cadence: "year", trialing: false, practices: 1, locations: 2 },
        { cadence: "year", trialing: true, practices: 4, locations: 4 },
      ],
      topRows: [
        { practiceId: "p1", name: "Example Vet", cadence: "month", overageCents: "2800", costMicros: "30000000" },
      ],
    });

    expect(report.units.find((u) => u.unit === "ai_action")).toMatchObject({
      billableUnits: 1300,
      overageUnits: 150,
      overageUsd: 12,
      estimatedCostUsd: 32.5,
      eventsWithoutCost: 2,
    });
    expect(report.units.find((u) => u.unit === "text_segment")?.overageUsd).toBe(20);
    expect(report.units.find((u) => u.unit === "scribe_minute")?.overageUnits).toBe(0);

    const monthly = report.cadences.find((c) => c.cadence === "month")!;
    const annual = report.cadences.find((c) => c.cadence === "year")!;
    const monthlyBase = 3 * 99; // Three locations at the regular monthly rate.
    expect(monthly).toMatchObject({
      payingPractices: 2,
      payingLocations: 3,
      baseMonthlyRevenueUsd: monthlyBase,
      overageUsd: 28,
    });
    // Annual plans bill overage too; base is $790/12 per location.
    expect(annual).toMatchObject({
      payingLocations: 2,
      trialingPractices: 4,
      baseMonthlyRevenueUsd: 131.67,
      overageUsd: 4,
    });

    expect(report.totals.overageUsd).toBe(32);
    expect(report.totals.estimatedCostUsd).toBe(50.5);
    expect(report.totals.baseRevenueInWindowUsd).toBeCloseTo(((monthlyBase + 131.67) * 30) / (365.25 / 12), 1);
    expect(report.totals.costShare).toBeGreaterThan(0);
    expect(report.meterQueue).toMatchObject({ pendingRows: 3, pendingUnits: 12, sentInWindow: 40 });
    expect(report.topPractices).toEqual([
      { practiceId: "p1", name: "Example Vet", cadence: "month", overageUsd: 28, estimatedCostUsd: 30 },
    ]);
  });

  it("reports no cost share without revenue", () => {
    const report = buildUsageBillingReport({
      asOf: new Date(),
      windowDays: 7,
      unitRows: [],
      queue: undefined,
      subscriptionRows: [],
      topRows: [],
    });
    expect(report.totals).toEqual({
      baseRevenueInWindowUsd: 0,
      overageUsd: 0,
      estimatedCostUsd: 0,
      costShare: null,
    });
  });
});
