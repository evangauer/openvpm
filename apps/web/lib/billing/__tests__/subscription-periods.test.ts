import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { subscriptionUsageBillingFields } from "../subscription-periods";

const unix = (iso: string) => Math.floor(new Date(iso).getTime() / 1000);

beforeEach(() => {
  vi.stubEnv("STRIPE_PRICE_CLOUD_LOCATION", "price_monthly");
  vi.stubEnv("STRIPE_PRICE_CLOUD_LOCATION_ANNUAL", "price_annual");
  vi.stubEnv("STRIPE_PRICE_AI_ACTION_OVERAGE", "price_ai_action");
  vi.stubEnv("STRIPE_PRICE_SCRIBE_MINUTE_OVERAGE", "price_scribe_minute");
  vi.stubEnv("STRIPE_PRICE_TEXT_SEGMENT_OVERAGE", "price_text_segment");
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("subscription usage billing fields", () => {
  it("stores a monthly subscription's period and billed locations", () => {
    expect(
      subscriptionUsageBillingFields(
        {
          status: "active",
          items: {
            data: [
              {
                id: "si_loc",
                quantity: 3,
                price: { id: "price_monthly", recurring: { interval: "month" } },
                current_period_start: unix("2026-11-03T15:00:00Z"),
                current_period_end: unix("2026-12-03T15:00:00Z"),
              },
            ],
          },
        },
        "legacy",
      ),
    ).toEqual({
      billingCadence: "month",
      billingPeriodStart: new Date("2026-11-03T15:00:00Z"),
      billingPeriodEnd: new Date("2026-12-03T15:00:00Z"),
      usagePeriodStart: new Date("2026-11-03T15:00:00Z"),
      usagePeriodEnd: new Date("2026-12-03T15:00:00Z"),
      billedLocationQuantity: 3,
    });
  });

  it("uses the monthly overage item's period on an annual subscription", () => {
    const fields = subscriptionUsageBillingFields(
      {
        status: "active",
        items: {
          data: [
            {
              id: "si_loc",
              quantity: 2,
              price: { id: "price_annual", recurring: { interval: "year" } },
              current_period_start: unix("2026-02-10T00:00:00Z"),
              current_period_end: unix("2027-02-10T00:00:00Z"),
            },
            {
              id: "si_ai",
              quantity: undefined as never,
              price: {
                id: "price_ai_action",
                recurring: { interval: "month", usage_type: "metered" },
              },
              current_period_start: unix("2026-11-10T00:00:00Z"),
              current_period_end: unix("2026-12-10T00:00:00Z"),
            },
          ],
        },
      },
      "legacy",
    );
    expect(fields).toMatchObject({
      billingCadence: "year",
      billingPeriodEnd: new Date("2027-02-10T00:00:00Z"),
      usagePeriodStart: new Date("2026-11-10T00:00:00Z"),
      usagePeriodEnd: new Date("2026-12-10T00:00:00Z"),
      billedLocationQuantity: 2,
    });
  });

  it("derives a monthly window for an annual plan without overage items yet", () => {
    const fields = subscriptionUsageBillingFields(
      {
        status: "active",
        items: {
          data: [
            {
              id: "si_loc",
              quantity: 1,
              price: { id: "price_annual" },
              current_period_start: unix("2026-02-10T00:00:00Z"),
              current_period_end: unix("2027-02-10T00:00:00Z"),
            },
          ],
        },
      },
      "legacy",
      new Date("2026-11-20T00:00:00Z"),
    );
    expect(fields.usagePeriodStart).toEqual(new Date("2026-11-10T00:00:00Z"));
    expect(fields.usagePeriodEnd).toEqual(new Date("2026-12-10T00:00:00Z"));
  });

  it("treats the trial as one usage period", () => {
    const fields = subscriptionUsageBillingFields(
      {
        status: "trialing",
        items: {
          data: [
            {
              id: "si_loc",
              quantity: 1,
              price: { id: "price_annual" },
              current_period_start: unix("2026-11-03T16:20:00Z"),
              current_period_end: unix("2026-11-17T05:00:00Z"),
            },
          ],
        },
      },
      "legacy",
    );
    expect(fields.usagePeriodStart).toEqual(new Date("2026-11-03T16:20:00Z"));
    expect(fields.usagePeriodEnd).toEqual(new Date("2026-11-17T05:00:00Z"));
  });
});
