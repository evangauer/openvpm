import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { countSmsSegments, isGsm7, smsSegmentsFor } from "../sms-segments";

// The footer every hosted text carries (kept in sync with sms-dispatch.ts).
const SMS_COMPLIANCE_FOOTER = "Reply STOP to opt out or HELP for help.";

describe("SMS segment counting", () => {
  it("sends plain text as GSM-7: 160 in one segment, 153 per part after", () => {
    expect(countSmsSegments("")).toEqual({ encoding: "GSM-7", units: 0, segments: 0 });
    expect(smsSegmentsFor("a".repeat(160))).toBe(1);
    expect(smsSegmentsFor("a".repeat(161))).toBe(2);
    expect(smsSegmentsFor("a".repeat(306))).toBe(2);
    expect(smsSegmentsFor("a".repeat(307))).toBe(3);
  });

  it("counts GSM-7 extension characters as two and never splits them", () => {
    expect(countSmsSegments("€")).toMatchObject({ encoding: "GSM-7", units: 2 });
    expect(smsSegmentsFor("{".repeat(80))).toBe(1);
    expect(smsSegmentsFor("{".repeat(81))).toBe(2);
    // 152 plain + one escape pair: 154 septets do not fit in 153, the pair
    // moves whole to the next part.
    expect(smsSegmentsFor(`${"a".repeat(152)}€${"a".repeat(10)}`)).toBe(2);
  });

  it("switches to UCS-2 for anything outside GSM-7: 70 in one, 67 per part", () => {
    expect(isGsm7("Reply “STOP”")).toBe(false);
    expect(countSmsSegments("ü")).toMatchObject({ encoding: "GSM-7" });
    expect(countSmsSegments("ç").encoding).toBe("UCS-2");
    expect(smsSegmentsFor("ж".repeat(70))).toBe(1);
    expect(smsSegmentsFor("ж".repeat(71))).toBe(2);
    expect(smsSegmentsFor("ж".repeat(134))).toBe(2);
    expect(smsSegmentsFor("ж".repeat(135))).toBe(3);
  });

  it("counts emoji as two UTF-16 units and keeps the pair together", () => {
    expect(countSmsSegments("🐶")).toEqual({ encoding: "UCS-2", units: 2, segments: 1 });
    expect(smsSegmentsFor("🐶".repeat(35))).toBe(1);
    expect(smsSegmentsFor("🐶".repeat(36))).toBe(2);
    // 66 units then an emoji: the pair cannot straddle the 67-unit boundary.
    expect(smsSegmentsFor(`${"ж".repeat(66)}🐶${"ж".repeat(5)}`)).toBe(2);
  });

  it("counts the opt-out footer as part of the billed body", () => {
    const dispatch = readFileSync(new URL("../sms-dispatch.ts", import.meta.url), "utf8");
    expect(dispatch).toContain(`SMS_COMPLIANCE_FOOTER = "${SMS_COMPLIANCE_FOOTER}"`);
    // Usage is metered from the attempt's final body, footer included.
    expect(dispatch).toContain("body: attempt.body,");
    const body = `Example Vet: Bella is due for her rabies booster next week. ${SMS_COMPLIANCE_FOOTER}`;
    expect(body.length).toBeGreaterThan(60);
    expect(smsSegmentsFor(body)).toBe(1);
    const long = `Example Vet: ${"x".repeat(130)} ${SMS_COMPLIANCE_FOOTER}`;
    expect(long.length).toBeGreaterThan(160);
    expect(smsSegmentsFor(long)).toBe(2);
  });
});
