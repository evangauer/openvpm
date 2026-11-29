import type { UsageUnit } from "@openpims/db";
import { stripe as legacyStripe, subscriptionStripe } from "@/lib/stripe";
import { subscriptionBillingAccount } from "./stripe-accounts";

/**
 * Stripe Billing Meters bridge. The app decides what is included and what is
 * overage; only over-allowance units are reported, one meter per usage unit,
 * each billed by a flat per-unit monthly price (docs/usage-billing.md).
 *
 * Every event carries `timestamp` = when the usage happened, so it lands in
 * the billing period it belongs to even when reconciliation sends it later.
 * Stripe accepts timestamps up to 35 days old; older overage cannot be sent.
 *
 * Meter event names must match the `event_name` configured on the meters
 * (see docs/usage-billing.md). Customer mapping is by `stripe_customer_id`.
 */
export const STRIPE_METER_EVENT_ENVS: Record<UsageUnit, string> = {
  ai_action: "STRIPE_METER_EVENT_AI_ACTION_OVERAGE",
  scribe_minute: "STRIPE_METER_EVENT_SCRIBE_MINUTE_OVERAGE",
  text_segment: "STRIPE_METER_EVENT_TEXT_SEGMENT_OVERAGE",
};

export const DEFAULT_METER_EVENT_NAMES: Record<UsageUnit, string> = {
  ai_action: "openvpm_ai_action_overage",
  scribe_minute: "openvpm_scribe_minute_overage",
  text_segment: "openvpm_text_segment_overage",
};

/** Stripe rejects meter events with timestamps older than 35 days. */
export const STRIPE_METER_EVENT_MAX_AGE_MS = 35 * 24 * 60 * 60 * 1000;
/** Keep a margin so an event queued near the limit is not sent too late. */
export const METER_SEND_MAX_AGE_MS = 34 * 24 * 60 * 60 * 1000;

export function meterEventName(unit: UsageUnit): string {
  return (
    process.env[STRIPE_METER_EVENT_ENVS[unit]]?.trim() ||
    DEFAULT_METER_EVENT_NAMES[unit]
  );
}

/** Whether Stripe would still accept an event that happened at `occurredAt`. */
export function meterTimestampSendable(
  occurredAt: Date,
  now: Date = new Date(),
): boolean {
  return now.getTime() - occurredAt.getTime() <= METER_SEND_MAX_AGE_MS;
}

/**
 * Report over-allowance units to Stripe. Never throws into the caller; returns
 * false so the event stays queued for reconciliation. `identifier` makes the
 * event idempotent across retries.
 */
export async function recordMeterEvent(opts: {
  unit: UsageUnit;
  stripeCustomerId: string;
  billingAccount?: string | null;
  value: number;
  identifier: string;
  occurredAt: Date;
}): Promise<boolean> {
  try {
    const value = Math.floor(opts.value);
    if (!Number.isFinite(value) || value <= 0) return false;
    const account = subscriptionBillingAccount(opts.billingAccount);
    const stripe = account === "legacy" ? legacyStripe : subscriptionStripe(account);
    if (!stripe) return false;
    await stripe.billing.meterEvents.create({
      event_name: meterEventName(opts.unit),
      payload: {
        stripe_customer_id: opts.stripeCustomerId,
        value: String(value),
      },
      identifier: opts.identifier,
      timestamp: Math.floor(opts.occurredAt.getTime() / 1000),
    });
    return true;
  } catch (e) {
    console.error("[meter] failed to record Stripe meter event", opts.unit, e);
    return false;
  }
}
