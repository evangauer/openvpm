import { describe, it, expect, vi, afterEach } from "vitest";
import {
  PLANS,
  getPlan,
  planHasFeature,
  isEntitled,
  withinSeatLimit,
  withinLocationLimit,
  isTrialActive,
  effectiveTier,
  hasHostedFullAccess,
  normalizeBillingStatus,
  billingEnforced,
  noCardTrialEnabled,
  estimatedCloudBaseMonthlyUsd,
  estimatedCloudBaseAnnualUsd,
  tierForStripePrice,
  cloudCheckoutPriceIds,
  billingCadenceForStripePrice,
  cloudOveragePriceIds,
  legacyMeteredPriceIds,
  overageBillingConfigured,
  CLOUD_USAGE_PRICING,
  STRIPE_OVERAGE_PRICE_ENVS,
  stripePriceIdFromEnv,
  STRIPE_PRICE_CLOUD_LOCATION_ENV,
  STRIPE_PRICE_CLOUD_LOCATION_ANNUAL_ENV,
  STRIPE_PRICE_CLOUD_USER_ENV,
  STRIPE_PRICE_CLOUD_LEGACY_ENV,
  STRIPE_PRICE_AI_OVERAGE_ENV,
  STRIPE_PRICE_SMS_OVERAGE_ENV,
  CLOUD_LOCATION_UNIT_PRICE_MONTHLY_USD,
  CLOUD_LOCATION_UNIT_PRICE_ANNUAL_USD,
  CLOUD_SEAT_UNIT_PRICE_MONTHLY_USD,
  ALL_FEATURES,
} from "../plans";

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("getPlan", () => {
  it("returns the matching plan and falls back to free", () => {
    expect(getPlan("cloud").tier).toBe("cloud");
    expect(getPlan(null).tier).toBe("free");
    expect(getPlan("nonsense").tier).toBe("free");
  });
  it("maps legacy starter/pro tiers onto cloud", () => {
    expect(getPlan("starter").tier).toBe("cloud");
    expect(getPlan("pro").tier).toBe("cloud");
  });
});

describe("planHasFeature (parity)", () => {
  it("cloud and enterprise include every feature; free (lapsed/unpaid) includes none", () => {
    for (const f of ALL_FEATURES) {
      expect(planHasFeature("cloud", f)).toBe(true);
      expect(planHasFeature("enterprise", f)).toBe(true);
      expect(planHasFeature("pro", f)).toBe(true); // legacy → cloud
      expect(planHasFeature("free", f)).toBe(false);
    }
  });
});

describe("isEntitled", () => {
  it("self-host (not enforced) unlocks everything regardless of tier", () => {
    expect(isEntitled("free", "agent", false)).toBe(true);
    expect(isEntitled(null, "sms", false)).toBe(true);
  });
  it("hosted (enforced) gates free/lapsed but allows cloud + enterprise", () => {
    expect(isEntitled("free", "agent", true)).toBe(false);
    expect(isEntitled("cloud", "agent", true)).toBe(true);
    expect(isEntitled("enterprise", "apiAccess", true)).toBe(true);
  });
});

describe("seat + location limits", () => {
  it("not enforced always passes", () => {
    expect(withinSeatLimit("free", 999, false)).toBe(true);
    expect(withinLocationLimit("cloud", 999, false)).toBe(true);
  });
  it("cloud has unlimited seats + locations (billed by quantity)", () => {
    expect(withinSeatLimit("cloud", 100000, true)).toBe(true);
    expect(withinLocationLimit("cloud", 50, true)).toBe(true);
  });
});

describe("trials", () => {
  const now = new Date("2026-06-07T00:00:00Z");
  const future = new Date("2026-06-20T00:00:00Z");
  const past = new Date("2026-06-01T00:00:00Z");

  it("isTrialActive only when status=trialing and not expired", () => {
    expect(isTrialActive("trialing", future, now)).toBe(true);
    expect(isTrialActive("trialing", past, now)).toBe(false);
    expect(isTrialActive("active", future, now)).toBe(false);
    expect(isTrialActive("trialing", null, now)).toBe(false);
  });

  it("effectiveTier grants cloud during an active trial, then reverts to stored tier", () => {
    expect(effectiveTier("free", "trialing", future, now)).toBe("cloud");
    expect(effectiveTier("free", "trialing", past, now)).toBe("free");
    expect(effectiveTier("cloud", "active", future, now)).toBe("cloud");
    expect(effectiveTier("pro", "active", future, now)).toBe("cloud"); // legacy → cloud
  });

  it("an active trial unlocks gated features even on the free tier", () => {
    const tier = effectiveTier("free", "trialing", future, now);
    expect(isEntitled(tier, "agent", true)).toBe(true);
  });
});

describe("PLANS pricing", () => {
  it("uses flat per-location Cloud pricing, free self-host, and custom enterprise", () => {
    expect(PLANS.free.locationUnitPriceMonthlyUsd).toBe(0);
    expect(PLANS.free.seatUnitPriceMonthlyUsd).toBe(0);
    expect(PLANS.cloud.locationUnitPriceMonthlyUsd).toBe(
      CLOUD_LOCATION_UNIT_PRICE_MONTHLY_USD,
    );
    expect(PLANS.cloud.seatUnitPriceMonthlyUsd).toBe(
      CLOUD_SEAT_UNIT_PRICE_MONTHLY_USD,
    );
    expect(PLANS.enterprise.locationUnitPriceMonthlyUsd).toBeNull();
    expect(PLANS.enterprise.seatUnitPriceMonthlyUsd).toBeNull();
  });

  it("estimates base Cloud subscription from locations (flat, unlimited staff)", () => {
    // Flat per-location model: staff count does not affect the base.
    expect(estimatedCloudBaseMonthlyUsd(2, 5)).toBe(198);
    expect(estimatedCloudBaseMonthlyUsd(0, 0)).toBe(99);
    expect(estimatedCloudBaseAnnualUsd(2, 5)).toBe(1580);
    expect(CLOUD_LOCATION_UNIT_PRICE_ANNUAL_USD).toBe(790);
  });

  it("keeps customer-facing plan blurbs scoped to shipped hosted capabilities", () => {
    expect(PLANS.free.blurb).toContain("Self-host OpenVPM");
    expect(PLANS.free.blurb.toLowerCase()).not.toContain("full product");

    expect(PLANS.cloud.blurb).toContain("supported integration hooks");
    expect(PLANS.cloud.blurb.toLowerCase()).not.toContain("every feature");
    expect(PLANS.cloud.blurb.toLowerCase()).not.toContain("full pims");
  });
});

describe("hosted full access", () => {
  const now = new Date("2026-06-07T00:00:00Z");
  const future = new Date("2026-06-20T00:00:00Z");
  const past = new Date("2026-06-01T00:00:00Z");

  it("self-host is fully writable regardless of billing state", () => {
    expect(hasHostedFullAccess("free", "none", null, now, false)).toBe(true);
  });

  it("allows active trial and active paid subscription", () => {
    expect(hasHostedFullAccess("free", "trialing", future, now, true)).toBe(
      true,
    );
    expect(hasHostedFullAccess("cloud", "active", past, now, true)).toBe(true);
  });

  it("keeps retrying paid subscriptions writable but blocks terminal billing states", () => {
    expect(hasHostedFullAccess("free", "trialing", past, now, true)).toBe(
      false,
    );
    expect(hasHostedFullAccess("cloud", "past_due", future, now, true)).toBe(
      true,
    );
    expect(hasHostedFullAccess("cloud", "unpaid", future, now, true)).toBe(
      false,
    );
    expect(hasHostedFullAccess("cloud", "canceled", future, now, true)).toBe(
      false,
    );
    expect(hasHostedFullAccess("free", "none", null, now, true)).toBe(false);
  });

  it("preserves retrying and terminal Stripe statuses distinctly", () => {
    expect(normalizeBillingStatus("past_due")).toBe("past_due");
    expect(normalizeBillingStatus("unpaid")).toBe("unpaid");
  });
});

describe("hosted billing enforcement flag", () => {
  it("trims the hosted billing env flag before enforcing SaaS gates", () => {
    vi.stubEnv("HOSTED_BILLING_ENABLED", " true ");

    expect(billingEnforced()).toBe(true);
  });

  it("keeps hosted billing disabled for missing, blank, or non-true values", () => {
    expect(billingEnforced()).toBe(false);

    vi.stubEnv("HOSTED_BILLING_ENABLED", "   ");
    expect(billingEnforced()).toBe(false);

    vi.stubEnv("HOSTED_BILLING_ENABLED", "TRUE");
    expect(billingEnforced()).toBe(false);
  });
});

describe("metered overage", () => {
  it("prices Cloud usage exactly as decided, per location", () => {
    expect(CLOUD_USAGE_PRICING.ai_action).toMatchObject({
      includedPerLocation: 300,
      overagePriceUsd: 0.08,
      trialCap: 100,
    });
    expect(CLOUD_USAGE_PRICING.scribe_minute).toMatchObject({
      includedPerLocation: 300,
      overagePriceUsd: 0.03,
      trialCap: 300,
    });
    expect(CLOUD_USAGE_PRICING.text_segment).toMatchObject({
      includedPerLocation: 1000,
      overagePriceUsd: 0.04,
      // Texting waits for the first paid invoice.
      trialCap: 0,
    });
  });

  it("keeps every overage price a whole number of cents with margin over cost", () => {
    for (const pricing of Object.values(CLOUD_USAGE_PRICING)) {
      const cents = pricing.overagePriceUsd * 100;
      expect(Math.abs(cents - Math.round(cents))).toBeLessThan(1e-9);
      expect(pricing.overagePriceUsd).toBeGreaterThanOrEqual(
        pricing.estimatedCostUsd * 3,
      );
    }
  });

  it("cloud carries the usage table; free/enterprise do not bill overage", () => {
    expect(PLANS.cloud.usage).toBe(CLOUD_USAGE_PRICING);
    expect(PLANS.free.usage).toBeNull();
    expect(PLANS.enterprise.usage).toBeNull();
  });

  it("cloudOveragePriceIds reads one trimmed price env per usage unit", () => {
    expect(cloudOveragePriceIds()).toEqual({});
    expect(overageBillingConfigured()).toBe(false);
    vi.stubEnv(STRIPE_OVERAGE_PRICE_ENVS.ai_action, " price_ai ");
    vi.stubEnv(STRIPE_OVERAGE_PRICE_ENVS.scribe_minute, "price_scribe");
    expect(cloudOveragePriceIds()).toEqual({
      ai_action: "price_ai",
      scribe_minute: "price_scribe",
    });
    expect(overageBillingConfigured()).toBe(false);
    vi.stubEnv(STRIPE_OVERAGE_PRICE_ENVS.text_segment, "price_text");
    expect(overageBillingConfigured()).toBe(true);
  });

  it("reads the separate account's overage prices for its clinics", () => {
    vi.stubEnv("STRIPE_OPENVPM_PRICE_AI_ACTION_OVERAGE", "price_ai_openvpm");
    vi.stubEnv(STRIPE_OVERAGE_PRICE_ENVS.ai_action, "price_ai_legacy");
    expect(cloudOveragePriceIds("openvpm")).toEqual({ ai_action: "price_ai_openvpm" });
  });

  it("ignores blank configured overage price envs", () => {
    vi.stubEnv(STRIPE_OVERAGE_PRICE_ENVS.ai_action, "   ");
    vi.stubEnv(STRIPE_PRICE_AI_OVERAGE_ENV, "   ");
    vi.stubEnv(STRIPE_PRICE_SMS_OVERAGE_ENV, "\n");

    expect(cloudOveragePriceIds()).toEqual({});
    expect(legacyMeteredPriceIds()).toEqual([]);
  });

  it("lists the earlier tiered prices so sync can retire them", () => {
    vi.stubEnv(STRIPE_PRICE_AI_OVERAGE_ENV, " price_ai_old ");
    vi.stubEnv(STRIPE_PRICE_SMS_OVERAGE_ENV, "price_sms_old");
    expect(legacyMeteredPriceIds()).toEqual(["price_ai_old", "price_sms_old"]);
  });
});

describe("Stripe price mapping", () => {
  it("normalizes checkout price envs before billing line items use them", () => {
    vi.stubEnv(STRIPE_PRICE_CLOUD_LOCATION_ENV, " price_location ");
    vi.stubEnv(STRIPE_PRICE_CLOUD_USER_ENV, "   ");

    expect(cloudCheckoutPriceIds()).toEqual({
      locationPriceId: "price_location",
      seatPriceId: undefined,
    });
  });

  it("recognizes the previous monthly price without offering it at checkout", () => {
    vi.stubEnv("STRIPE_OPENVPM_PRICE_CLOUD_LOCATION_PREVIOUS", "price_previous");
    vi.stubEnv("STRIPE_OPENVPM_PRICE_CLOUD_LOCATION", "price_new");
    expect(tierForStripePrice("price_previous")).toBe("cloud");
    expect(billingCadenceForStripePrice("price_previous")).toBe("month");
    expect(cloudCheckoutPriceIds("month", "openvpm").locationPriceId).toBe("price_new");
  });

  it("selects and maps the annual Cloud location price", () => {
    vi.stubEnv(STRIPE_PRICE_CLOUD_LOCATION_ENV, "price_monthly");
    vi.stubEnv(STRIPE_PRICE_CLOUD_LOCATION_ANNUAL_ENV, " price_annual ");

    expect(cloudCheckoutPriceIds("year").locationPriceId).toBe("price_annual");
    expect(billingCadenceForStripePrice("price_monthly")).toBe("month");
    expect(billingCadenceForStripePrice("price_annual")).toBe("year");
    expect(tierForStripePrice("price_annual")).toBe("cloud");
  });

  it("returns undefined for blank Stripe price envs", () => {
    vi.stubEnv(STRIPE_PRICE_CLOUD_LOCATION_ENV, "   ");

    expect(
      stripePriceIdFromEnv(STRIPE_PRICE_CLOUD_LOCATION_ENV),
    ).toBeUndefined();
  });

  it("maps split Cloud prices and legacy Cloud price to the cloud tier", () => {
    vi.stubEnv(STRIPE_PRICE_CLOUD_LOCATION_ENV, " price_location ");
    vi.stubEnv(STRIPE_PRICE_CLOUD_USER_ENV, "price_user");
    vi.stubEnv(STRIPE_PRICE_CLOUD_LEGACY_ENV, "price_legacy");

    expect(tierForStripePrice("price_location")).toBe("cloud");
    expect(tierForStripePrice(" price_location ")).toBe("cloud");
    expect(tierForStripePrice("price_user")).toBe("cloud");
    expect(tierForStripePrice("price_legacy")).toBe("cloud");
    expect(tierForStripePrice("price_other")).toBeNull();
  });

  it("does not map blank Stripe price envs or blank input", () => {
    vi.stubEnv(STRIPE_PRICE_CLOUD_LOCATION_ENV, "   ");

    expect(tierForStripePrice("")).toBeNull();
    expect(tierForStripePrice("   ")).toBeNull();
    expect(tierForStripePrice("price_location")).toBeNull();
  });
});


describe("hosted trial payment collection", () => {
  it.each([undefined, "", "false", " FALSE ", "1", "invalid"])(
    "requires payment details when the legacy override is %s",
    (value) => {
      vi.stubEnv("HOSTED_NO_CARD_TRIAL", value);
      expect(noCardTrialEnabled()).toBe(false);
    },
  );

  it("allows the legacy trial only through an explicit true override", () => {
    vi.stubEnv("HOSTED_NO_CARD_TRIAL", " TRUE ");
    expect(noCardTrialEnabled()).toBe(true);
  });
});


describe("separate OpenVPM price catalog", () => {
  it("maps both accounts but never falls back across accounts for checkout", () => {
    vi.stubEnv("STRIPE_PRICE_CLOUD_LOCATION", "price_legacy");
    vi.stubEnv("STRIPE_OPENVPM_PRICE_CLOUD_LOCATION", "price_openvpm");
    vi.stubEnv("STRIPE_OPENVPM_PRICE_CLOUD_LOCATION_ANNUAL", "price_openvpm_annual");
    expect(cloudCheckoutPriceIds().locationPriceId).toBe("price_legacy");
    expect(cloudCheckoutPriceIds("month", "openvpm").locationPriceId).toBe("price_openvpm");
    expect(tierForStripePrice("price_openvpm")).toBe("cloud");
    expect(billingCadenceForStripePrice("price_openvpm_annual")).toBe("year");
    vi.stubEnv("STRIPE_OPENVPM_PRICE_CLOUD_LOCATION", "");
    expect(cloudCheckoutPriceIds("month", "openvpm").locationPriceId).toBeUndefined();
  });
});
