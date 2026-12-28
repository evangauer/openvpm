import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@openpims/db/client", () => ({ db: {} }));
vi.mock("@/lib/tenant-db", () => ({ withSystem: vi.fn() }));
vi.mock("@/lib/email", () => ({ sendComebackOfferEmail: vi.fn() }));
vi.mock("@/lib/email-lifecycle", () => ({ sendOptionalPlatformEmail: vi.fn() }));

const {
  comebackOfferConfig,
  comebackOfferLeftOut,
  comebackOfferSending,
  timeAway,
} = await import("../comeback-offer");

const NOW = new Date("2027-01-05T16:00:00Z");

afterEach(() => {
  vi.unstubAllEnvs();
});

// Who is picked from real rows is tested in
// server/__tests__/comeback-offer.integration.test.ts.
describe("come-back offer", () => {
  it("is off without a valid first date, and holds the rest without a second", () => {
    vi.stubEnv("COMEBACK_OFFER_OTHERS_AT", "2027-01-07T00:00:00-05:00");
    for (const value of ["", " ", "soon"]) {
      vi.stubEnv("COMEBACK_OFFER_ACTIVE_AT", value);
      expect(comebackOfferConfig()).toBeNull();
    }
    vi.stubEnv("COMEBACK_OFFER_ACTIVE_AT", " 2027-01-05T00:00:00-05:00 ");
    expect(comebackOfferConfig()).toEqual({
      activeAt: new Date("2027-01-05T05:00:00Z"),
      othersAt: new Date("2027-01-07T05:00:00Z"),
    });
    vi.stubEnv("COMEBACK_OFFER_OTHERS_AT", "later");
    expect(comebackOfferConfig()).toMatchObject({ othersAt: null });
  });

  it("sends each group from its own date and stops after two weeks", () => {
    const config = {
      activeAt: new Date("2027-01-05T05:00:00Z"),
      othersAt: new Date("2027-01-07T05:00:00Z"),
    };
    const sending = (audience: "active" | "tried" | "registered", at: string) =>
      comebackOfferSending(audience, config, new Date(at));

    expect(sending("active", "2027-01-04T16:00:00Z")).toBe(false);
    expect(sending("active", "2027-01-05T16:00:00Z")).toBe(true);
    expect(sending("active", "2027-01-18T16:00:00Z")).toBe(true);
    expect(sending("active", "2027-01-19T16:00:00Z")).toBe(false);
    expect(sending("tried", "2027-01-06T16:00:00Z")).toBe(false);
    expect(sending("tried", "2027-01-07T16:00:00Z")).toBe(true);
    expect(sending("registered", "2027-01-07T16:00:00Z")).toBe(true);
    expect(
      comebackOfferSending("tried", { ...config, othersAt: null }, NOW),
    ).toBe(false);
  });

  it("never promises the low month to a clinic Checkout would charge in full", () => {
    const clinic = {
      practiceId: "p-1",
      practiceName: "Neighborhood Veterinary",
      billingStatus: "trialing",
      trialEndsAt: "2026-09-01 15:00:00+00",
      createdAt: "2026-08-18 15:00:00+00",
      stripeCustomerId: null,
      adminEmail: "owner@example.com",
      adminName: null,
      adminVerified: true,
      selfHost: false,
      answered: false,
      hadLastNote: false,
      emailed: false,
    };
    expect(comebackOfferLeftOut(clinic, NOW)).toBeNull();
    for (const change of [
      { stripeCustomerId: "cus_1" },
      { billingStatus: "canceled" },
      { trialEndsAt: "2027-02-01 15:00:00+00" },
    ]) {
      expect(comebackOfferLeftOut({ ...clinic, ...change }, NOW)).toBe("no_offer");
    }
  });

  it("says when the clinic was here in words that are true on the day", () => {
    const lastHere = new Date("2026-08-18T15:00:00Z");
    expect(timeAway(lastHere, new Date("2026-12-28T16:00:00Z"))).toBe("earlier this year");
    expect(timeAway(lastHere, NOW)).toBe("last year");
    expect(timeAway(lastHere, new Date("2028-01-05T16:00:00Z"))).toBe("a while back");
  });
});
