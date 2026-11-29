import type Stripe from "stripe";
import { monthlyWindowContaining } from "./allowance";
import type { BillingCadence } from "./catalog";
import {
  billingCadenceForStripePrice,
  cloudLocationPriceIds,
  cloudOveragePriceIds,
} from "./plans";
import type { SubscriptionBillingAccount } from "./stripe-accounts";

/**
 * The usage-billing facts a Stripe subscription carries, as stored on the
 * practice by the subscription webhooks:
 *
 * - billing period: the licensed location item's current period (a month or
 *   a year), and the billed location quantity allowances scale with;
 * - usage period: the monthly window allowances reset on. That is the
 *   overage items' own period (they are monthly on annual subscriptions too),
 *   or the monthly billing period, or during a trial the trial itself.
 *
 * Periods come from subscription items: Stripe reports `current_period_*` per
 * item, so a mixed-interval subscription has one period per interval.
 */
export interface SubscriptionUsageBillingFields {
  billingCadence: BillingCadence | null;
  billingPeriodStart: Date | null;
  billingPeriodEnd: Date | null;
  usagePeriodStart: Date | null;
  usagePeriodEnd: Date | null;
  billedLocationQuantity: number | null;
}

type ItemLike = Pick<Stripe.SubscriptionItem, "id" | "quantity"> & {
  price?: {
    id?: string | null;
    recurring?: { interval?: string | null; usage_type?: string | null } | null;
  } | null;
  current_period_start?: number | null;
  current_period_end?: number | null;
};

type SubscriptionLike = {
  status: string;
  items?: { data?: ItemLike[] | null } | null;
};

function fromUnix(value: number | null | undefined): Date | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return null;
  return new Date(value * 1000);
}

function itemPeriod(item: ItemLike | undefined): { start: Date; end: Date } | null {
  const start = fromUnix(item?.current_period_start);
  const end = fromUnix(item?.current_period_end);
  return start && end && end.getTime() > start.getTime() ? { start, end } : null;
}

export function subscriptionUsageBillingFields(
  subscription: SubscriptionLike,
  account: SubscriptionBillingAccount,
  now: Date = new Date(),
): SubscriptionUsageBillingFields {
  const items = subscription.items?.data ?? [];
  const locationPriceIds = new Set(
    cloudLocationPriceIds(account).map((entry) => entry.priceId),
  );
  const overagePriceIds = new Set(Object.values(cloudOveragePriceIds(account)));

  const licensed =
    items.find((item) => item.price?.id && locationPriceIds.has(item.price.id)) ??
    items.find(
      (item) =>
        item.price?.recurring?.usage_type !== "metered" &&
        !(item.price?.id && overagePriceIds.has(item.price.id)),
    );
  const usageItem = items.find(
    (item) => item.price?.id && overagePriceIds.has(item.price.id),
  );

  const billingCadence: BillingCadence | null = licensed
    ? (billingCadenceForStripePrice(licensed.price?.id) ??
      (licensed.price?.recurring?.interval === "year" ? "year" : "month"))
    : null;
  const billing = itemPeriod(licensed);
  const usage = itemPeriod(usageItem);

  let usagePeriod: { start: Date; end: Date } | null = null;
  if (subscription.status === "trialing") {
    // Every item's period ends at the trial end during a trial.
    usagePeriod = billing ?? usage;
  } else if (usage) {
    usagePeriod = usage;
  } else if (billing && billingCadence === "year") {
    usagePeriod = monthlyWindowContaining(billing.start, now);
  } else {
    usagePeriod = billing;
  }

  const quantity = licensed?.quantity;
  return {
    billingCadence,
    billingPeriodStart: billing?.start ?? null,
    billingPeriodEnd: billing?.end ?? null,
    usagePeriodStart: usagePeriod?.start ?? null,
    usagePeriodEnd: usagePeriod?.end ?? null,
    billedLocationQuantity:
      typeof quantity === "number" && Number.isFinite(quantity) && quantity >= 0
        ? Math.floor(quantity)
        : null,
  };
}

/** Cleared when a subscription ends, so a new one starts from a clean slate. */
export const CLEARED_USAGE_BILLING_FIELDS = {
  billingCadence: null,
  billingPeriodStart: null,
  billingPeriodEnd: null,
  usagePeriodStart: null,
  usagePeriodEnd: null,
  billedLocationQuantity: null,
  usageMetersAttachedAt: null,
} as const;
