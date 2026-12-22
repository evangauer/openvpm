import { describe, expect, it } from "vitest";
import { firstChargeNote } from "../first-charge-note";

const EXTRA = "Taxes and usage overages are extra.";

describe("first charge note", () => {
  const input = {
    firstMonthOffer: false,
    trialDaysLeft: null,
    cadence: "month" as const,
    locationCount: 1,
  };

  it("quotes the first-month offer for every location", () => {
    const offered = { ...input, firstMonthOffer: true };
    expect(firstChargeNote(offered)).toBe(
      `$0.99 for your first month, then automatic monthly renewal. ${EXTRA}`,
    );
    expect(firstChargeNote({ ...offered, locationCount: 3 })).toContain("$2.97 for");
    expect(firstChargeNote({ ...offered, cadence: "year" })).toBe(
      `Billed today and annually thereafter. ${EXTRA}`,
    );
  });

  it("promises no charge today only while a trial is running", () => {
    expect(firstChargeNote({ ...input, trialDaysLeft: 1 })).toBe(
      "No charge today. 1 trial day remaining.",
    );
    // The last day of a running trial, then a clinic without one.
    expect(firstChargeNote({ ...input, trialDaysLeft: 0 })).toBe(
      "No charge today. 0 trial days remaining.",
    );
    expect(firstChargeNote(input)).toBe(
      `Billed today and monthly thereafter. ${EXTRA}`,
    );
  });
});
