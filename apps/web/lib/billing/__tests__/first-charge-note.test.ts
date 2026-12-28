import { describe, expect, it } from "vitest";
import { firstCharge } from "../first-charge-note";

const EXTRAS = "Taxes and usage overages are extra.";

describe("first charge", () => {
  const input = {
    firstMonthOffer: false,
    trialDaysLeft: null,
    cadence: "month" as const,
    locationCount: 1,
    monthlyUsd: 99,
    annualUsd: 790,
  };

  it("leads with the first-month offer and says what follows", () => {
    const offered = { ...input, firstMonthOffer: true };
    expect(firstCharge(offered)).toEqual({
      amount: "$0.99 for your first month",
      note: `Then $99 a month, renewed automatically until you cancel. ${EXTRAS}`,
    });
    expect(
      firstCharge({ ...offered, locationCount: 3, monthlyUsd: 297 }),
    ).toEqual({
      amount: "$2.97 for your first month",
      note: `Then $297 a month, renewed automatically until you cancel. ${EXTRAS}`,
    });
    // The offer is a monthly price.
    expect(firstCharge({ ...offered, cadence: "year" })).toEqual({
      amount: "$790 billed once per year",
      note: `Billed today and annually thereafter. ${EXTRAS}`,
    });
  });

  it("promises no charge today only while a trial is running", () => {
    expect(firstCharge({ ...input, trialDaysLeft: 1 })).toEqual({
      amount: "$99 billed monthly",
      note: "No charge today. 1 trial day remaining.",
    });
    // The last day of a running trial, then a clinic without one.
    expect(firstCharge({ ...input, trialDaysLeft: 0 }).note).toBe(
      "No charge today. 0 trial days remaining.",
    );
    expect(firstCharge(input)).toEqual({
      amount: "$99 billed monthly",
      note: `Billed today and monthly thereafter. ${EXTRAS}`,
    });
  });
});
