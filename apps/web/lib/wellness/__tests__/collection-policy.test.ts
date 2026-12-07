import { describe, it, expect } from "vitest";
import {
  canReplayCreate,
  collectionStatus,
  wellnessConsent,
  CREATE_REPLAY_WINDOW_MS,
} from "../collection-policy";
describe("wellness collection safety policy", () => {
  it("never replays an expired provider create identity", () => {
    const start = new Date("2026-12-01T00:00:00Z");
    expect(
      canReplayCreate(start, new Date(+start + CREATE_REPLAY_WINDOW_MS - 1)),
    ).toBe(true);
    expect(
      canReplayCreate(start, new Date(+start + CREATE_REPLAY_WINDOW_MS)),
    ).toBe(false);
  });
  it.each([
    ["requires_action", "authentication_required"],
    ["processing", "pending"],
    ["requires_capture", "pending"],
    ["requires_confirmation", "pending"],
    ["requires_payment_method", "failed"],
    ["canceled", "cancelled"],
    ["succeeded", "succeeded"],
  ] as const)("maps %s truthfully to %s", (status, expected) =>
    expect(collectionStatus({ status })).toBe(expected),
  );
  it("distinguishes off-session authentication declines from other declines", () => {
    expect(collectionStatus({ status: "requires_payment_method", last_payment_error: { code: "authentication_required" } })).toBe("authentication_required");
    expect(collectionStatus({ status: "requires_payment_method", last_payment_error: { code: "card_declined" } })).toBe("failed");
  });
  it("consent binds tax-inclusive price, interval, scope and revocation", () => {
    const consent = wellnessConsent("Pet Care", 10800, "usd", "monthly");
    expect(consent).toContain("USD 108.00 monthly");
    expect(consent).toContain("Existing invoices and periods before today are excluded");
    expect(consent).toContain("does not cancel my plan");
    expect(consent).not.toBe(
      wellnessConsent("Pet Care", 10900, "usd", "monthly"),
    );
  });
});
