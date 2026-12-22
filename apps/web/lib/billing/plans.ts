/**
 * Hosted plan model + entitlements.
 *
 * Open-source posture: the OSS / self-host edition is NEVER crippled. Billing is
 * OFF by default (`HOSTED_BILLING_ENABLED` unset) — self-host runs without
 * hosted subscription gates. We monetize hosting + scale (locations) + heavy
 * usage, not by locking the open core.
 *
 * Pricing (managed Cloud): ONE simple self-serve tier — flat $99/mo or
 * $790/yr per active location, unlimited staff. Hosted entitlements are included while
 * trialing/active, with AI enabled after signed billing setup during a trial.
 * Each location includes an allowance of AI actions, Scribe minutes and text
 * segments per usage period, with metered overage beyond (CLOUD_USAGE_PRICING
 * below is the single source of those numbers). Enterprise = custom.
 */

import { envFlagEnabled } from "@/lib/env-bool";
import { subscriptionBillingEnv, type SubscriptionBillingAccount } from "./stripe-accounts";
import {
  CLOUD_ANNUAL_PRICE_USD,
  CLOUD_MONTHLY_PRICE_USD,
  type BillingCadence,
} from "@/lib/billing/catalog";
import { trialEndOfCalendarDay } from "@/lib/billing/trial-days";
import type { UsageUnit } from "@openpims/db";

export type { UsageUnit };

export type PlanTier = "free" | "cloud" | "enterprise";

/**
 * Legacy tier strings (from the earlier starter/pro model) map onto `cloud`, so
 * existing practice rows and any old Stripe prices keep resolving cleanly.
 */
const LEGACY_CLOUD_TIERS = new Set(["starter", "pro", "professional"]);

/** Capabilities. With feature parity these are unlocked on every paid tier. */
export type Feature =
  | "agent" // OpenVPM Agent (AI)
  | "sms" // SMS sending
  | "advancedReporting"
  | "apiAccess" // public /api/v1 + webhooks
  | "multiLocation"
  | "integrations";

export const ALL_FEATURES: Feature[] = [
  "agent",
  "sms",
  "advancedReporting",
  "apiAccess",
  "multiLocation",
  "integrations",
];

/** Managed Cloud list price: flat per active location, unlimited staff. */
export const CLOUD_LOCATION_UNIT_PRICE_MONTHLY_USD = CLOUD_MONTHLY_PRICE_USD;
/** Annual price per location. */
export const CLOUD_LOCATION_UNIT_PRICE_ANNUAL_USD = CLOUD_ANNUAL_PRICE_USD;
/** No per-seat charge under the flat model (kept at 0 for type/back-compat). */
export const CLOUD_SEAT_UNIT_PRICE_MONTHLY_USD = 0;

/**
 * The usage units a Cloud location includes, what each unit costs past the
 * allowance, and the trial hard stops. Every allowance, price, cap and label
 * in the app and in docs/usage-billing.md comes from here.
 *
 * - `includedPerLocation`: units included per billed location per usage
 *   period (the monthly window the allowance resets on).
 * - `overagePriceUsd`: flat price per unit above the allowance. Each must be a
 *   whole number of cents so it maps onto a flat per-unit Stripe price.
 * - `trialCap`: hard stop per clinic during the trial (no overage in a
 *   trial). 0 = not available until the first paid invoice.
 * - `estimatedCostUsd`: our rough provider cost per unit, used only for the
 *   operator margin view. Kept here so price and cost are reviewed together.
 */
export interface UsageUnitPricing {
  unit: UsageUnit;
  label: string;
  /** Singular / plural nouns for UI copy. */
  noun: { one: string; other: string };
  includedPerLocation: number;
  overagePriceUsd: number;
  trialCap: number;
  estimatedCostUsd: number;
}

export const CLOUD_USAGE_PRICING: Record<UsageUnit, UsageUnitPricing> = {
  ai_action: {
    unit: "ai_action",
    label: "AI actions",
    noun: { one: "AI action", other: "AI actions" },
    includedPerLocation: 300,
    overagePriceUsd: 0.08,
    trialCap: 100,
    estimatedCostUsd: 0.025,
  },
  scribe_minute: {
    unit: "scribe_minute",
    label: "Scribe minutes",
    noun: { one: "Scribe minute", other: "Scribe minutes" },
    includedPerLocation: 300,
    overagePriceUsd: 0.03,
    trialCap: 300,
    // Transcription on Gemini Flash (about $0.0075 a minute) plus the note
    // draft spread over a visit.
    estimatedCostUsd: 0.0085,
  },
  text_segment: {
    unit: "text_segment",
    label: "Text segments",
    noun: { one: "text segment", other: "text segments" },
    includedPerLocation: 1000,
    overagePriceUsd: 0.04,
    trialCap: 0,
    estimatedCostUsd: 0.012,
  },
};

export const USAGE_UNIT_ORDER: UsageUnit[] = [
  "ai_action",
  "scribe_minute",
  "text_segment",
];

/**
 * Operator abuse alert, per billed location per usage period. Overage is
 * billed, so these sit far above the allowance and only flag volume worth a
 * human look.
 */
export const USAGE_ABUSE_ALERT_PER_LOCATION: Record<UsageUnit, number> = {
  ai_action: 3000,
  scribe_minute: 6000,
  text_segment: 10000,
};

/** Back-compat aliases for older callers (per location, per usage period). */
export const CLOUD_AI_OVERAGE_PRICE_USD = CLOUD_USAGE_PRICING.ai_action.overagePriceUsd;
export const CLOUD_SMS_OVERAGE_PRICE_USD = CLOUD_USAGE_PRICING.text_segment.overagePriceUsd;

/** Env vars holding Stripe Price IDs for hosted billing (PRIVATE). */
export const STRIPE_PRICE_CLOUD_LOCATION_ENV = "STRIPE_PRICE_CLOUD_LOCATION";
export const STRIPE_PRICE_CLOUD_LOCATION_ANNUAL_ENV =
  "STRIPE_PRICE_CLOUD_LOCATION_ANNUAL";
export const STRIPE_PRICE_CLOUD_USER_ENV = "STRIPE_PRICE_CLOUD_USER";
/** Legacy one-price Cloud env. Kept only for old subscription/webhook mapping. */
export const STRIPE_PRICE_CLOUD_LEGACY_ENV = "STRIPE_PRICE_CLOUD";
/**
 * Flat per-unit monthly metered prices for usage above the allowance. Each is
 * attached to a Stripe meter (see docs/usage-billing.md); the app reports only
 * over-allowance units to those meters.
 */
export const STRIPE_OVERAGE_PRICE_ENVS: Record<UsageUnit, string> = {
  ai_action: "STRIPE_PRICE_AI_ACTION_OVERAGE",
  scribe_minute: "STRIPE_PRICE_SCRIBE_MINUTE_OVERAGE",
  text_segment: "STRIPE_PRICE_TEXT_SEGMENT_OVERAGE",
};
/**
 * Earlier tiered metered prices (a $0 first tier per subscription). They are
 * removed from subscriptions once the new overage prices are configured and
 * are never reported to again.
 */
export const STRIPE_PRICE_SMS_OVERAGE_ENV = "STRIPE_PRICE_SMS_OVERAGE";
export const STRIPE_PRICE_AI_OVERAGE_ENV = "STRIPE_PRICE_AI_OVERAGE";

function nonBlank(value: string | null | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

export function stripePriceIdFromEnv(name: string): string | undefined {
  return nonBlank(process.env[name]);
}

export interface PlanDefinition {
  tier: PlanTier;
  name: string;
  /** Monthly location unit price in USD. null = custom / contact sales. */
  locationUnitPriceMonthlyUsd: number | null;
  /** Monthly staff-seat unit price in USD. null = custom / contact sales. */
  seatUnitPriceMonthlyUsd: number | null;
  blurb: string;
  /** Max staff seats. null = unlimited. */
  seatLimit: number | null;
  /** Max locations. null = unlimited (billed by quantity). */
  locationLimit: number | null;
  /** Premium features included in this tier. */
  features: Feature[];
  /**
   * Included usage per billed location per usage period and overage prices.
   * null = no metered usage (self-host fallback tier, or custom contracts).
   */
  usage: Record<UsageUnit, UsageUnitPricing> | null;
  /** Env var holding the recurring location Stripe Price ID for this tier. */
  stripeLocationPriceEnv?: string;
  /** Env var holding the recurring staff-user Stripe Price ID for this tier. */
  stripeSeatPriceEnv?: string;
  /** Whether this tier is self-serve purchasable (vs. contact sales). */
  selfServe: boolean;
}

export const PLANS: Record<PlanTier, PlanDefinition> = {
  free: {
    // Self-host gets the ungated app via billingEnforced()=false,
    // NOT via this feature list. On hosted, `free` is also the lapsed/unpaid
    // fallback tier — so its entitlements MUST be empty to gate non-payers.
    tier: "free",
    name: "Free (self-host)",
    locationUnitPriceMonthlyUsd: 0,
    seatUnitPriceMonthlyUsd: 0,
    blurb:
      "Self-host OpenVPM on your own infrastructure. Free forever, no lock-in.",
    seatLimit: null,
    locationLimit: null,
    features: [],
    usage: null,
    selfServe: true,
  },
  cloud: {
    tier: "cloud",
    name: "Cloud",
    locationUnitPriceMonthlyUsd: CLOUD_LOCATION_UNIT_PRICE_MONTHLY_USD,
    seatUnitPriceMonthlyUsd: CLOUD_SEAT_UNIT_PRICE_MONTHLY_USD,
    blurb:
      "We host the managed PIMS: agent access, SMS-ready shared inbox, reporting, scoped API/webhooks, multi-location tools, and supported integration hooks. $99/mo or $790/yr per location, unlimited staff.",
    seatLimit: null, // unlimited staff under the flat model
    locationLimit: null, // billed by location quantity, not capped
    features: [...ALL_FEATURES],
    usage: CLOUD_USAGE_PRICING,
    stripeLocationPriceEnv: STRIPE_PRICE_CLOUD_LOCATION_ENV,
    stripeSeatPriceEnv: STRIPE_PRICE_CLOUD_USER_ENV,
    selfServe: true,
  },
  enterprise: {
    tier: "enterprise",
    name: "Enterprise",
    locationUnitPriceMonthlyUsd: null,
    seatUnitPriceMonthlyUsd: null,
    blurb:
      "Dedicated or in-region instance, SSO, BAA/DPA compliance, white-glove migration, and priority support.",
    seatLimit: null,
    locationLimit: null,
    features: [...ALL_FEATURES],
    usage: null,
    selfServe: false,
  },
};

export const PLAN_ORDER: PlanTier[] = ["free", "cloud", "enterprise"];

export function getPlan(tier?: string | null): PlanDefinition {
  const t = tier ?? "free";
  if (LEGACY_CLOUD_TIERS.has(t)) return PLANS.cloud;
  return PLANS[t as PlanTier] ?? PLANS.free;
}

/** Map a Stripe Price ID back to a plan tier (via the configured env vars). */
export function tierForStripePrice(
  priceId: string | null | undefined,
): PlanTier | null {
  const normalizedPriceId = nonBlank(priceId);
  if (!normalizedPriceId) return null;
  const cloudPriceEnvs = [
    STRIPE_PRICE_CLOUD_LOCATION_ENV,
    "STRIPE_PRICE_CLOUD_LOCATION_PREVIOUS",
    STRIPE_PRICE_CLOUD_LOCATION_ANNUAL_ENV,
    STRIPE_PRICE_CLOUD_USER_ENV,
    STRIPE_PRICE_CLOUD_LEGACY_ENV,
  ];
  for (const env of cloudPriceEnvs) {
    if (["legacy", "openvpm"].some((account) =>
      stripePriceIdFromEnv(subscriptionBillingEnv(env, account as SubscriptionBillingAccount)) === normalizedPriceId
    )) return "cloud";
  }
  return null;
}

export function cloudCheckoutPriceIds(cadence: BillingCadence = "month", account: SubscriptionBillingAccount = "legacy"): {
  locationPriceId?: string;
  seatPriceId?: string;
} {
  return {
    locationPriceId: stripePriceIdFromEnv(
      subscriptionBillingEnv(cadence === "year"
        ? STRIPE_PRICE_CLOUD_LOCATION_ANNUAL_ENV
        : STRIPE_PRICE_CLOUD_LOCATION_ENV, account),
    ),
    seatPriceId: account === "legacy" ? stripePriceIdFromEnv(STRIPE_PRICE_CLOUD_USER_ENV) : undefined,
  };
}

/** Configured licensed Cloud prices that quantity sync may encounter. */
export function cloudLocationPriceIds(account: SubscriptionBillingAccount = "legacy"): Array<{
  cadence: BillingCadence;
  priceId: string;
}> {
  const previous = stripePriceIdFromEnv(subscriptionBillingEnv("STRIPE_PRICE_CLOUD_LOCATION_PREVIOUS", account));
  const prices = (["month", "year"] as const).flatMap((cadence) => {
    const priceId = cloudCheckoutPriceIds(cadence, account).locationPriceId;
    return priceId ? [{ cadence, priceId }] : [];
  });
  if (previous) prices.push({ cadence: "month", priceId: previous });
  return prices;
}

/** Map a configured Cloud location Price back to its billing cadence. */
export function billingCadenceForStripePrice(
  priceId: string | null | undefined,
): BillingCadence | null {
  const normalizedPriceId = nonBlank(priceId);
  if (!normalizedPriceId) return null;
  return (
    [...cloudLocationPriceIds(), ...cloudLocationPriceIds("openvpm")].find((entry) => entry.priceId === normalizedPriceId)
      ?.cadence ?? null
  );
}

/**
 * Overage Stripe Price IDs per usage unit, if configured. Sync attaches them
 * to every Cloud subscription (monthly and annual) after Checkout. Absent =
 * overage is computed and kept locally, but nothing is reported to Stripe.
 */
export function cloudOveragePriceIds(
  account: SubscriptionBillingAccount = "legacy",
): Partial<Record<UsageUnit, string>> {
  const ids: Partial<Record<UsageUnit, string>> = {};
  for (const unit of USAGE_UNIT_ORDER) {
    const id = stripePriceIdFromEnv(
      subscriptionBillingEnv(STRIPE_OVERAGE_PRICE_ENVS[unit], account),
    );
    if (id) ids[unit] = id;
  }
  return ids;
}

/** Every overage price is configured, so Stripe can bill all three meters. */
export function overageBillingConfigured(
  account: SubscriptionBillingAccount = "legacy",
): boolean {
  const ids = cloudOveragePriceIds(account);
  return USAGE_UNIT_ORDER.every((unit) => Boolean(ids[unit]));
}

/** The earlier tiered metered prices, removed from subscriptions by sync. */
export function legacyMeteredPriceIds(
  account: SubscriptionBillingAccount = "legacy",
): string[] {
  return [STRIPE_PRICE_AI_OVERAGE_ENV, STRIPE_PRICE_SMS_OVERAGE_ENV].flatMap(
    (env) => {
      const id = stripePriceIdFromEnv(subscriptionBillingEnv(env, account));
      return id ? [id] : [];
    },
  );
}

export function estimatedCloudBaseMonthlyUsd(
  locationCount: number,
  billableSeatCount: number,
): number {
  return (
    Math.max(1, locationCount) * CLOUD_LOCATION_UNIT_PRICE_MONTHLY_USD +
    Math.max(0, billableSeatCount) * CLOUD_SEAT_UNIT_PRICE_MONTHLY_USD
  );
}

export function estimatedCloudBaseAnnualUsd(
  locationCount: number,
  billableSeatCount: number,
): number {
  return (
    Math.max(1, locationCount) * CLOUD_LOCATION_UNIT_PRICE_ANNUAL_USD +
    Math.max(0, billableSeatCount) * CLOUD_SEAT_UNIT_PRICE_MONTHLY_USD
  );
}

/** Normalize a Stripe subscription status to our billingStatus values. */
export function normalizeBillingStatus(
  status: string | null | undefined,
): string {
  switch (status) {
    case "trialing":
      return "trialing";
    case "active":
      return "active";
    case "past_due":
      return "past_due";
    case "unpaid":
      return "unpaid";
    case "canceled":
    case "incomplete_expired":
      return "canceled";
    default:
      return status ?? "none";
  }
}

/** Pure: does this tier include this feature? (With parity, every paid tier does.) */
export function planHasFeature(
  tier: string | null | undefined,
  feature: Feature,
): boolean {
  return getPlan(tier).features.includes(feature);
}

/** Length of the new-practice free trial on the hosted service. */
export const TRIAL_DAYS = 14;

/**
 * Hosted trials require payment details before access by default. Stripe starts
 * the trial when Checkout completes; merely registering does not start it.
 * HOSTED_NO_CARD_TRIAL=true explicitly opts into the legacy immediate trial.
 * Existing trials retain their original expiry and self-host remains ungated.
 */
export function noCardTrialEnabled(): boolean {
  return process.env.HOSTED_NO_CARD_TRIAL?.trim().toLowerCase() === "true";
}

/** The trial-end timestamp for a trial starting now (or at `from`). */
export function trialEndsAtFrom(from: Date = new Date()): Date {
  return trialEndOfCalendarDay(TRIAL_DAYS, "America/New_York", from);
}

/** Whether a practice is in an unexpired trial window. */
export function isTrialActive(
  billingStatus: string | null | undefined,
  trialEndsAt: Date | string | null | undefined,
  now: Date = new Date(),
): boolean {
  if (billingStatus !== "trialing" || !trialEndsAt) return false;
  return new Date(trialEndsAt).getTime() > now.getTime();
}

/**
 * Hosted write access: active trial, active paid/custom subscription, or a
 * paid/custom subscription in Stripe's retrying `past_due` state. Stripe's
 * terminal `unpaid` state remains read-only.
 */
export function hasHostedFullAccess(
  tier: string | null | undefined,
  billingStatus: string | null | undefined,
  trialEndsAt: Date | string | null | undefined,
  now: Date = new Date(),
  enforced: boolean = billingEnforced(),
): boolean {
  if (!enforced) return true;
  if (isTrialActive(billingStatus, trialEndsAt, now)) return true;
  if (billingStatus !== "active" && billingStatus !== "past_due") return false;
  return getPlan(tier).tier !== "free";
}

/**
 * The tier whose entitlements actually apply right now. An active trial grants
 * full Cloud access; once it lapses we fall back to the stored tier.
 */
export function effectiveTier(
  tier: string | null | undefined,
  billingStatus: string | null | undefined,
  trialEndsAt: Date | string | null | undefined,
  now: Date = new Date(),
): PlanTier {
  if (isTrialActive(billingStatus, trialEndsAt, now)) return "cloud";
  const t = tier ?? "free";
  if (LEGACY_CLOUD_TIERS.has(t)) return "cloud";
  return PLANS[t as PlanTier] ? (t as PlanTier) : "free";
}

/**
 * Whether hosted billing is enforced (i.e. we're the managed service). Off by
 * default so self-host / OSS runs with everything unlocked.
 */
export function billingEnforced(): boolean {
  return envFlagEnabled("HOSTED_BILLING_ENABLED");
}

/**
 * Effective entitlement check. When billing is not enforced (self-host), every
 * feature is entitled. `enforced` is injectable for testing.
 */
export function isEntitled(
  tier: string | null | undefined,
  feature: Feature,
  enforced: boolean = billingEnforced(),
): boolean {
  if (!enforced) return true;
  return planHasFeature(tier, feature);
}

/** Seat-limit check. Unlimited (null) or self-host (not enforced) always passes. */
export function withinSeatLimit(
  tier: string | null | undefined,
  currentSeats: number,
  enforced: boolean = billingEnforced(),
): boolean {
  if (!enforced) return true;
  const limit = getPlan(tier).seatLimit;
  return limit === null || currentSeats < limit;
}

/** Location-limit check. Unlimited (null) or self-host (not enforced) always passes. */
export function withinLocationLimit(
  tier: string | null | undefined,
  currentLocations: number,
  enforced: boolean = billingEnforced(),
): boolean {
  if (!enforced) return true;
  const limit = getPlan(tier).locationLimit;
  return limit === null || currentLocations < limit;
}
