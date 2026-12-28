import { and, asc, eq, inArray, isNotNull, isNull, or, sql, type SQL } from "drizzle-orm";
import { locations, practices, users } from "@openpims/db";
import { db as rootDb, type Database } from "@openpims/db/client";
import { withSystem } from "@/lib/tenant-db";
import { alertOps } from "@/lib/alerts";
import { stripe as legacyStripe, subscriptionStripe } from "@/lib/stripe";
import { inFirstMonthOffer } from "./first-month-offer";
import { subscriptionBillingAccount } from "./stripe-accounts";
import {
  STRIPE_PRICE_CLOUD_LEGACY_ENV,
  billingCadenceForStripePrice,
  billingEnforced,
  cloudCheckoutPriceIds,
  cloudLocationPriceIds,
  cloudOveragePriceIds,
  estimatedCloudBaseAnnualUsd,
  estimatedCloudBaseMonthlyUsd,
  legacyMeteredPriceIds,
  overageBillingConfigured,
  stripePriceIdFromEnv,
  USAGE_UNIT_ORDER,
} from "./plans";
import type { BillingCadence } from "./catalog";

export type BillingSyncStatus = "ok" | "skipped" | "legacy" | "error";

export interface BillingSyncState {
  status: BillingSyncStatus;
  message: string;
  updatedAt: string;
  locationCount: number;
  billableSeatCount: number;
  billingCadence?: BillingCadence;
}

export interface BillableCounts {
  locationCount: number;
  billableSeatCount: number;
}

interface PracticeSettings {
  billingSync?: BillingSyncState;
  [k: string]: unknown;
}

export function countBillableStaffRows(
  rows: Array<{ deletedAt?: Date | string | null }>
): number {
  return rows.filter((row) => !row.deletedAt).length;
}

export async function countBillableLocationsAndSeats(
  db: Database,
  practiceId: string
): Promise<BillableCounts> {
  const [locationRow, staffRow] = await Promise.all([
    db
      .select({ c: sql<number>`count(*)::int` })
      .from(locations)
      .where(and(eq(locations.practiceId, practiceId), isNull(locations.deletedAt))),
    db
      .select({ c: sql<number>`count(*)::int` })
      .from(users)
      .where(and(eq(users.practiceId, practiceId), isNull(users.deletedAt))),
  ]);

  return {
    locationCount: Math.max(1, Number(locationRow[0]?.c ?? 0)),
    billableSeatCount: Math.max(0, Number(staffRow[0]?.c ?? 0)),
  };
}

async function writeBillingSyncState(
  db: Database,
  practiceId: string,
  state: BillingSyncState
): Promise<void> {
  await db
    .update(practices)
    .set({
      settings: sql`coalesce(${practices.settings}, '{}'::jsonb)
        || ${JSON.stringify({ billingSync: state })}::jsonb`,
    })
    .where(and(eq(practices.id, practiceId), isNull(practices.deletedAt)));
}

function buildState(
  status: BillingSyncStatus,
  message: string,
  counts: BillableCounts,
  billingCadence?: BillingCadence,
): BillingSyncState {
  return {
    status,
    message,
    updatedAt: new Date().toISOString(),
    ...counts,
    ...(billingCadence ? { billingCadence } : {}),
  };
}

export async function readBillingSyncState(
  db: Database,
  practiceId: string
): Promise<BillingSyncState | null> {
  const [practice] = await db
    .select({ settings: practices.settings })
    .from(practices)
    .where(and(eq(practices.id, practiceId), isNull(practices.deletedAt)))
    .limit(1);
  if (!practice) return null;

  const settings = (practice.settings ?? {}) as PracticeSettings;
  return settings.billingSync ?? null;
}

export async function syncPracticeSubscriptionQuantities(opts: {
  db: Database;
  practiceId: string;
  subscriptionId?: string | null;
  alertOnError?: boolean;
}): Promise<BillingSyncState> {
  const { db, practiceId } = opts;
  const [practice] = await db
    .select({
      stripeSubscriptionId: practices.stripeSubscriptionId,
      stripeBillingAccount: practices.stripeBillingAccount,
      recoveryHold: practices.recoveryHold,
    })
    .from(practices)
    .where(and(eq(practices.id, practiceId), isNull(practices.deletedAt)))
    .limit(1)
    .for("share", { of: practices });

  if (!practice) {
    return buildState(
      "skipped",
      "Practice is unavailable for billing sync.",
      { locationCount: 0, billableSeatCount: 0 }
    );
  }

  if (practice.recoveryHold) {
    return buildState(
      "skipped",
      "Subscription quantity sync is paused during protected recovery.",
      { locationCount: 0, billableSeatCount: 0 }
    );
  }

  const counts = await countBillableLocationsAndSeats(db, practiceId);

  if (!billingEnforced()) {
    return buildState("skipped", "Self-host billing is not enforced.", counts);
  }

  const subscriptionId = opts.subscriptionId ?? practice.stripeSubscriptionId ?? null;
  if (!subscriptionId) {
    const state = buildState("skipped", "No Stripe subscription to sync yet.", counts);
    await writeBillingSyncState(db, practiceId, state);
    return state;
  }

  const billingAccount = subscriptionBillingAccount(practice.stripeBillingAccount);
  const stripe = billingAccount === "legacy" ? legacyStripe : subscriptionStripe(billingAccount);
  const locationPrices = cloudLocationPriceIds(billingAccount);
  const { seatPriceId } = cloudCheckoutPriceIds("month", billingAccount);
  if (locationPrices.length === 0) {
    const state = buildState(
      "error",
      "Stripe Cloud location price ID is not configured.",
      counts
    );
    await writeBillingSyncState(db, practiceId, state);
    return state;
  }

  if (!stripe) {
    const state = buildState("error", "Stripe API key is not configured.", counts);
    await writeBillingSyncState(db, practiceId, state);
    return state;
  }

  try {
    const subscription = await stripe.subscriptions.retrieve(subscriptionId);
    const items = subscription.items.data;
    const locationItem = items.find((item) =>
      locationPrices.some((entry) => entry.priceId === item.price?.id),
    );
    const billingCadence = billingCadenceForStripePrice(locationItem?.price?.id);
    // Flat model bills locations only; legacy subscriptions may also carry a
    // per-seat item, which we keep in sync for back-compat when present.
    const seatItem = seatPriceId
      ? items.find((item) => item.price?.id === seatPriceId)
      : undefined;
    const legacyPriceId = stripePriceIdFromEnv(STRIPE_PRICE_CLOUD_LEGACY_ENV);
    const hasLegacyItem =
      !!legacyPriceId && items.some((item) => item.price?.id === legacyPriceId);

    if (!locationItem) {
      const state = buildState(
        hasLegacyItem ? "legacy" : "error",
        hasLegacyItem
          ? "Legacy Cloud subscription detected; quantity sync skipped."
          : "Stripe subscription is missing the Cloud location item.",
        counts
      );
      await writeBillingSyncState(db, practiceId, state);
      if (!hasLegacyItem && opts.alertOnError !== false) {
        await alertOps(
          "Subscription quantity sync failed",
          `${state.message} practice=${practiceId} subscription=${subscriptionId}`
        );
      }
      return state;
    }

    const updates: Promise<unknown>[] = [
      stripe.subscriptionItems.update(locationItem.id, {
        quantity: counts.locationCount,
        // Stripe prorates a changed quantity by default, at the regular price.
        // A location added in the discounted month joins at the renewal.
        ...(inFirstMonthOffer(subscription, billingAccount)
          ? { proration_behavior: "none" as const }
          : {}),
      }),
    ];
    if (seatItem) {
      updates.push(
        stripe.subscriptionItems.update(seatItem.id, {
          quantity: counts.billableSeatCount,
        })
      );
    }

    await Promise.all(updates);

    // Checkout shows only the per-location price (one clean product for the
    // clinic); the monthly overage items are attached here after the
    // subscription exists, on monthly AND annual plans. Idempotent: only add
    // what is missing, so this also self-heals older subscriptions.
    const overage = await attachOverageItems(stripe, {
      subscriptionId,
      billingAccount,
      billingCadence,
      billingMode: subscription.billing_mode?.type ?? null,
      items,
    });
    await db
      .update(practices)
      .set({
        billedLocationQuantity: counts.locationCount,
        // Overage is only reported for usage after every overage price is on
        // the subscription; keep the first time that became true.
        usageMetersAttachedAt: overage.allAttached
          ? sql`coalesce(${practices.usageMetersAttachedAt}, now())`
          : null,
      })
      .where(and(eq(practices.id, practiceId), isNull(practices.deletedAt)));

    const estimatedBase =
      billingCadence === "year"
        ? `${estimatedCloudBaseAnnualUsd(counts.locationCount, counts.billableSeatCount)} USD/yr`
        : `${estimatedCloudBaseMonthlyUsd(counts.locationCount, counts.billableSeatCount)} USD/mo`;
    const state = buildState(
      "ok",
      `Synced ${counts.locationCount} location(s)${
        seatItem ? ` and ${counts.billableSeatCount} staff seat(s)` : ", unlimited staff"
      }. Estimated base ${estimatedBase}.`,
      counts,
      billingCadence ?? undefined,
    );
    await writeBillingSyncState(db, practiceId, state);
    return state;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const state = buildState("error", message, counts);
    await writeBillingSyncState(db, practiceId, state);
    if (opts.alertOnError !== false) {
      await alertOps(
        "Subscription quantity sync failed",
        `practice=${practiceId} subscription=${subscriptionId}: ${message}`
      );
    }
    return state;
  }
}

type StripeClient = NonNullable<typeof legacyStripe>;

/**
 * Attach every configured overage price the subscription lacks and, once all
 * of them are present, remove the earlier tiered metered prices (the app's
 * ledger counts that usage against the new allowance instead).
 *
 * A monthly metered price on an annual subscription is a mixed-interval
 * subscription, which Stripe allows only in flexible billing mode. New
 * subscriptions default to it; older ones are migrated (one way) first.
 */
export async function attachOverageItems(
  stripe: StripeClient,
  input: {
    subscriptionId: string;
    billingAccount: ReturnType<typeof subscriptionBillingAccount>;
    billingCadence: BillingCadence | null;
    billingMode: string | null;
    items: Array<{ id: string; price?: { id?: string | null } | null }>;
  },
): Promise<{ allAttached: boolean; added: string[]; removed: string[] }> {
  const configured = cloudOveragePriceIds(input.billingAccount);
  const priceIds = USAGE_UNIT_ORDER.flatMap((unit) =>
    configured[unit] ? [configured[unit]!] : [],
  );
  const present = new Set(
    input.items.map((item) => item.price?.id).filter(Boolean) as string[],
  );
  const missing = priceIds.filter((priceId) => !present.has(priceId));

  let flexible = input.billingMode === "flexible";
  if (missing.length > 0 && input.billingCadence === "year" && !flexible) {
    await stripe.subscriptions.migrate(input.subscriptionId, {
      billing_mode: { type: "flexible" },
    });
    flexible = true;
  }
  for (const price of missing) {
    await stripe.subscriptionItems.create({
      subscription: input.subscriptionId,
      price,
      proration_behavior: "none",
    });
  }

  const allAttached = overageBillingConfigured(input.billingAccount);
  const removed: string[] = [];
  if (allAttached) {
    const legacy = new Set(legacyMeteredPriceIds(input.billingAccount));
    for (const item of input.items) {
      if (item.price?.id && legacy.has(item.price.id)) {
        // Stripe rejects `clear_usage` on a flexible-mode subscription, and a
        // rejected removal would leave the clinic without overage billing on
        // every later sync. Classic mode still needs it to remove a metered
        // item. Either way the removal itself creates no invoice.
        await stripe.subscriptionItems.del(
          item.id,
          flexible
            ? { proration_behavior: "none" }
            : { clear_usage: true, proration_behavior: "none" },
        );
        removed.push(item.id);
      }
    }
  }
  return { allAttached, added: missing, removed };
}

/**
 * Rollout and self-healing for usage billing: attach the overage prices to
 * live subscriptions that do not carry them yet (subscriptions created before
 * the prices existed, or whose last sync failed). Bounded per run and
 * oldest-synced first, so one stubborn subscription never starves the rest.
 * Failures are kept in each clinic's billing sync state, not alerted hourly.
 */
export async function syncSubscriptionsMissingOverage(
  opts: { limit?: number } = {},
): Promise<{ attempted: number; synced: number }> {
  if (!billingEnforced()) return { attempted: 0, synced: 0 };
  const accountScopes: SQL[] = [];
  if (overageBillingConfigured("legacy")) {
    accountScopes.push(
      or(isNull(practices.stripeBillingAccount), eq(practices.stripeBillingAccount, "legacy"))!,
    );
  }
  if (overageBillingConfigured("openvpm")) {
    accountScopes.push(eq(practices.stripeBillingAccount, "openvpm"));
  }
  if (accountScopes.length === 0) return { attempted: 0, synced: 0 };

  const limit = Math.min(Math.max(opts.limit ?? 25, 1), 100);
  const rows = await withSystem(rootDb, (tx) =>
    tx
      .select({ id: practices.id })
      .from(practices)
      .where(
        and(
          isNull(practices.deletedAt),
          eq(practices.recoveryHold, false),
          isNotNull(practices.stripeSubscriptionId),
          isNull(practices.usageMetersAttachedAt),
          inArray(practices.billingStatus, ["trialing", "active", "past_due"]),
          or(...accountScopes),
        ),
      )
      .orderBy(asc(practices.updatedAt))
      .limit(limit),
  );

  let synced = 0;
  for (const row of rows) {
    try {
      const state = await withSystem(rootDb, (tx) =>
        syncPracticeSubscriptionQuantities({
          db: tx,
          practiceId: row.id,
          alertOnError: false,
        }),
      );
      if (state.status === "ok") synced++;
    } catch (error) {
      console.error("[billing] overage item sync failed", row.id, error);
    }
  }
  return { attempted: rows.length, synced };
}

