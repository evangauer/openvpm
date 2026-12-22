import { describe, expect, it } from "vitest";
import { firstChargeNote } from "../first-charge-note";

const EXTRA = "Taxes and usage overages are extra.";

describe("first charge note", () => {
  const input = {
    newClinic: false,
    trialDaysLeft: null,
    cadence: "month" as const,
    locationCount: 1,
  };

  it("quotes the first-month offer to a new clinic, for every location", () => {
    const newClinic = { ...input, newClinic: true };
    expect(firstChargeNote(newClinic)).toBe(
      `$0.99 for your first month, then automatic monthly renewal. ${EXTRA}`,
    );
    expect(firstChargeNote({ ...newClinic, locationCount: 3 })).toContain("$2.97 for");
    expect(firstChargeNote({ ...newClinic, cadence: "year" })).toBe(
      `Billed today and annually thereafter. ${EXTRA}`,
    );
  });

  it("promises no charge today only while a trial is running", () => {
    expect(firstChargeNote({ ...input, trialDaysLeft: 1 })).toBe(
      "No charge today. 1 trial day remaining.",
    );
    // The last day of a running trial, then the same clinic a day later.
    expect(firstChargeNote({ ...input, trialDaysLeft: 0 })).toBe(
      "No charge today. 0 trial days remaining.",
    );
    expect(firstChargeNote(input)).toBe(
      `Billed today and monthly thereafter. ${EXTRA}`,
    );
  });
});
