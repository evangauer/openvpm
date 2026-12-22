import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  firstMonthOfferAvailable,
  firstMonthRenewal,
  inFirstMonthOffer,
  renewalTerms,
  type OfferSubscription,
} from "../first-month-offer";
import { renewalNoticeDue } from "../first-month-renewal-notices";

vi.mock("@openpims/db/client", () => ({ db: {} }));
vi.mock("@/lib/stripe", () => ({ subscriptionStripe: vi.fn() }));
vi.mock("@/lib/email", () => ({ sendFirstMonthRenewalEmail: vi.fn() }));

const seconds = (iso: string) => Date.parse(iso) / 1000;
const STARTED = seconds("2026-12-21T18:00:00Z");
const RENEWS = seconds("2027-01-21T18:00:00Z");

function subscription(
  overrides: Partial<OfferSubscription> = {},
  item: Partial<OfferSubscription["items"]["data"][number]> = {},
): OfferSubscription {
  return {
    status: "active",
    metadata: { offer: "first_month" },
    start_date: STARTED,
    cancel_at: null,
    cancel_at_period_end: false,
    items: {
      data: [
        {
          // Extra usage has its own item, which must not set the price.
          current_period_start: STARTED,
          current_period_end: RENEWS,
          price: { id: "price_overage", unit_amount: 4, currency: "usd" },
        },
        {
          quantity: 1,
          current_period_start: STARTED,
          current_period_end: RENEWS,
          price: { id: "price_monthly", unit_amount: 9900, currency: "usd" },
          ...item,
        },
      ],
    },
    ...overrides,
  };
}

beforeEach(() => {
  vi.stubEnv("STRIPE_OPENVPM_PRICE_CLOUD_LOCATION", "price_monthly");
  vi.stubEnv("STRIPE_OPENVPM_PRICE_CLOUD_LOCATION_ANNUAL", "price_annual");
});
afterEach(() => vi.unstubAllEnvs());

describe("who gets the first-month offer", () => {
  const now = new Date("2026-12-22T18:00:00Z");
  const available = (
    overrides: Partial<Parameters<typeof firstMonthOfferAvailable>[0]>,
  ) =>
    firstMonthOfferAvailable(
      {
        billingStatus: "none",
        trialEndsAt: null,
        stripeCustomerId: null,
        ...overrides,
      },
      now,
    );

  it("covers a first subscription, with or without an earlier free trial", () => {
    expect(available({})).toBe(true);
    for (const trialEndsAt of [
      new Date("2026-08-01T03:59:59Z"),
      "2026-08-01T03:59:59Z",
      now,
    ]) {
      expect(available({ billingStatus: "trialing", trialEndsAt })).toBe(true);
    }
  });

  it("waits for a running trial to end", () => {
    expect(
      available({
        billingStatus: "trialing",
        trialEndsAt: new Date(now.getTime() + 1),
      }),
    ).toBe(false);
  });

  it("leaves out clinics that already subscribed", () => {
    for (const billingStatus of [
      "none",
      "trialing",
      "active",
      "past_due",
      "unpaid",
      "canceled",
    ]) {
      expect(available({ billingStatus, stripeCustomerId: "cus_1" })).toBe(false);
      expect(
        available({
          billingStatus,
          stripeCustomerId: "cus_1",
          trialEndsAt: new Date("2026-08-01T03:59:59Z"),
        }),
      ).toBe(false);
    }
    // A plan set by hand has no Stripe customer.
    expect(available({ billingStatus: "active" })).toBe(false);
    expect(available({ billingStatus: null })).toBe(false);
  });
});

describe("first-month offer", () => {
  it("states the first regular charge for every billed location", () => {
    const renewal = firstMonthRenewal(subscription({}, { quantity: 3 }), "openvpm");
    expect(renewal).toEqual({
      renewsAt: new Date("2027-01-21T18:00:00Z"),
      locationCount: 3,
      unitAmountCents: 9900,
      amountCents: 29700,
      currency: "usd",
    });
    expect(renewalTerms(renewal!, "America/New_York")).toEqual({
      amount: "$297.00",
      date: "January 21, 2027",
      breakdown: "3 locations × $99.00 a month",
    });
  });

  it("uses the clinic's calendar for the date", () => {
    const renewal = firstMonthRenewal(
      subscription({}, { current_period_end: seconds("2027-01-21T02:00:00Z") }),
      "openvpm",
    )!;
    expect(renewalTerms(renewal, "America/Los_Angeles")).toMatchObject({
      date: "January 20, 2027",
      breakdown: "1 location × $99.00 a month",
    });
    for (const zone of [null, "", "Not/AZone"]) {
      expect(renewalTerms(renewal, zone).date).toBe("January 21, 2027");
    }
  });

  it("covers only the discounted month of a subscription that took the offer", () => {
    expect(inFirstMonthOffer(subscription(), "openvpm")).toBe(true);
    // Stripe still charges the regular price after a missed payment.
    expect(inFirstMonthOffer(subscription({ status: "past_due" }), "openvpm")).toBe(true);

    for (const other of [
      subscription({ metadata: {} }),
      subscription({ metadata: null }),
      subscription({ status: "canceled" }),
      subscription({}, {
        current_period_start: RENEWS,
        current_period_end: seconds("2027-02-21T18:00:00Z"),
      }),
      subscription({ items: { data: [] } }),
      // Switched to annual on the first day: no monthly charge follows.
      subscription({}, {
        price: { id: "price_annual", unit_amount: 79000, currency: "usd" },
      }),
    ]) {
      expect(inFirstMonthOffer(other, "openvpm")).toBe(false);
      expect(firstMonthRenewal(other, "openvpm")).toBeNull();
    }
    // The other Stripe account's price is not this subscription's plan.
    expect(inFirstMonthOffer(subscription(), "legacy")).toBe(false);
  });

  it("announces no charge once the clinic has canceled", () => {
    for (const canceled of [
      subscription({ cancel_at_period_end: true }),
      subscription({ cancel_at: RENEWS }),
    ]) {
      // Still in the first month, so an added location stays free of charge.
      expect(inFirstMonthOffer(canceled, "openvpm")).toBe(true);
      expect(firstMonthRenewal(canceled, "openvpm")).toBeNull();
    }
    expect(
      firstMonthRenewal(subscription({ cancel_at: RENEWS + 1 }), "openvpm"),
    ).not.toBeNull();
  });
});

describe("renewal notice timing", () => {
  const HOUR = 60 * 60 * 1000;

  it("opens two windows ahead of the renewal and closes at the charge", () => {
    const renewsAt = new Date(RENEWS * 1000);
    const due = (hoursBefore: number) =>
      renewalNoticeDue(renewsAt, new Date(renewsAt.getTime() - hoursBefore * HOUR));
    expect(due(8 * 24 + 7)).toBeNull();
    expect(due(8 * 24 + 6)).toBe("t-7");
    expect(due(4 * 24 + 7)).toBe("t-7");
    expect(due(4 * 24 + 6)).toBe("t-3");
    expect(due(1)).toBe("t-3");
    expect(due(0)).toBeNull();
    expect(due(-1)).toBeNull();
  });

  it.each([0, 1, 5, 6, 7, 12, 18, 23])(
    "sends both notices inside the card networks' limits when a clinic renews %i hours after the daily run",
    (offset) => {
      const firstRun = Date.parse("2027-01-01T15:00:00Z");
      const renewsAt = new Date(firstRun + 20 * 24 * HOUR + offset * HOUR);
      const sentHoursBefore = new Map<string, number>();
      for (let run = firstRun; run < renewsAt.getTime(); run += 24 * HOUR) {
        const notice = renewalNoticeDue(renewsAt, new Date(run));
        if (notice && !sentHoursBefore.has(notice)) {
          sentHoursBefore.set(notice, (renewsAt.getTime() - run) / HOUR);
        }
      }
      // Visa: at least 7 days. Mastercard: between 3 and 7 days.
      expect(sentHoursBefore.get("t-7")).toBeGreaterThanOrEqual(7 * 24);
      expect(sentHoursBefore.get("t-3")).toBeGreaterThanOrEqual(3 * 24);
      expect(sentHoursBefore.get("t-3")).toBeLessThanOrEqual(7 * 24);
    },
  );
});
