import { billingDate, billingMoney } from "./format";
import { cloudLocationPriceIds } from "./plans";
import type { SubscriptionBillingAccount } from "./stripe-accounts";

/**
 * The first-month offer: a low first month, then the regular monthly price.
 *
 * Checkout stamps the offer on the subscription it creates. Everything that
 * treats that month differently (the renewal notices, the first receipt, and
 * locations added before the first renewal) reads it from the subscription
 * through this file, so nothing has to guess from prices or dates.
 */
export const FIRST_MONTH_OFFER = "first_month";

const DAY_SECONDS = 24 * 60 * 60;

/**
 * Whether a clinic's next monthly Checkout starts with the low first month.
 * The offer is for a first subscription: a new clinic, or one whose free trial
 * ended without one. A trial that is still running ends at the regular price.
 * The billing page and Checkout both ask here, so they always agree.
 */
export function firstMonthOfferAvailable(
  practice: {
    billingStatus: string | null;
    trialEndsAt: Date | string | null;
    stripeCustomerId: string | null;
  },
  now: Date = new Date(),
): boolean {
  // Stripe only has a customer once a clinic has completed Checkout.
  if (practice.stripeCustomerId) return false;
  if (!practice.trialEndsAt) return practice.billingStatus === "none";
  return (
    practice.billingStatus === "trialing" &&
    new Date(practice.trialEndsAt).getTime() <= now.getTime()
  );
}

/** The parts of a Stripe subscription the offer depends on. */
export interface OfferSubscription {
  status: string;
  metadata?: Record<string, string> | null;
  start_date: number;
  cancel_at: number | null;
  cancel_at_period_end: boolean;
  items: { data: OfferSubscriptionItem[] };
}

interface OfferSubscriptionItem {
  quantity?: number;
  current_period_start: number;
  current_period_end: number;
  price: { id: string; unit_amount: number | null; currency: string };
}

/** The location item, while the subscription is in its discounted month. */
function firstMonthItem(
  subscription: OfferSubscription,
  account: SubscriptionBillingAccount,
): OfferSubscriptionItem | null {
  if (subscription.metadata?.offer !== FIRST_MONTH_OFFER) return null;
  // Stripe keeps charging both of these at renewal.
  if (subscription.status !== "active" && subscription.status !== "past_due") {
    return null;
  }
  const monthlyPriceIds = new Set(
    cloudLocationPriceIds(account)
      .filter((entry) => entry.cadence === "month")
      .map((entry) => entry.priceId),
  );
  const item = subscription.items.data.find((entry) =>
    monthlyPriceIds.has(entry.price.id),
  );
  // Each renewal moves the item's period on a month, so only the first period
  // starts when the subscription did.
  return item && item.current_period_start - subscription.start_date < DAY_SECONDS
    ? item
    : null;
}

/** Whether the clinic is still in the discounted first month. */
export function inFirstMonthOffer(
  subscription: OfferSubscription,
  account: SubscriptionBillingAccount,
): boolean {
  return firstMonthItem(subscription, account) !== null;
}

export interface FirstMonthRenewal {
  /** When the regular price is first charged. */
  renewsAt: Date;
  locationCount: number;
  unitAmountCents: number;
  amountCents: number;
  currency: string;
}

/**
 * The first charge at the regular price. Null outside the first month, and
 * when the clinic has already canceled and will not be charged again.
 */
export function firstMonthRenewal(
  subscription: OfferSubscription,
  account: SubscriptionBillingAccount,
): FirstMonthRenewal | null {
  const item = firstMonthItem(subscription, account);
  if (!item) return null;
  const endsAtRenewal =
    subscription.cancel_at_period_end ||
    (subscription.cancel_at !== null &&
      subscription.cancel_at <= item.current_period_end);
  const locationCount = item.quantity ?? 1;
  const unitAmountCents = item.price.unit_amount ?? 0;
  const amountCents = unitAmountCents * locationCount;
  if (endsAtRenewal || amountCents <= 0) return null;
  return {
    renewsAt: new Date(item.current_period_end * 1000),
    locationCount,
    unitAmountCents,
    amountCents,
    currency: item.price.currency,
  };
}

/** The same charge in the words the receipt and the notices use. */
export interface RenewalTerms {
  /** "$198.00" */
  amount: string;
  /** "January 21, 2027", on the clinic's calendar. */
  date: string;
  /** "2 locations × $99.00 a month" */
  breakdown: string;
}

export function renewalTerms(
  renewal: FirstMonthRenewal,
  timeZone?: string | null,
): RenewalTerms {
  const locations = `${renewal.locationCount} location${renewal.locationCount === 1 ? "" : "s"}`;
  return {
    amount: billingMoney(renewal.amountCents, renewal.currency),
    date: billingDate(renewal.renewsAt, timeZone),
    breakdown: `${locations} × ${billingMoney(renewal.unitAmountCents, renewal.currency)} a month`,
  };
}
