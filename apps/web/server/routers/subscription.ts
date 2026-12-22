import { allottedPreviewState, previewAllotmentsEnabled } from "@/lib/billing/preview-allotments";
import { readPreviewState, remainingPreviewAllotments } from "@/lib/billing/preview-reservations";
import { isCheckoutReturnPath } from "@/lib/billing/checkout-return-path";
import { z } from "zod";
import { and, eq, isNull } from "drizzle-orm";
import { TRPCError } from "@trpc/server";
import { createRouter, protectedProcedure, requireRole } from "../trpc";
import { practices } from "@openpims/db";
import {
  createSubscriptionCheckoutSession,
  createBillingPortalSession,
} from "@/lib/stripe";
import { isSafeCheckoutRedirectUrl } from "@/lib/checkout-redirect";
import {
  PLANS,
  PLAN_ORDER,
  billingEnforced,
  cloudCheckoutPriceIds,
  cloudLocationPriceIds,
  estimatedCloudBaseAnnualUsd,
  estimatedCloudBaseMonthlyUsd,
  CLOUD_LOCATION_UNIT_PRICE_ANNUAL_USD,
  CLOUD_LOCATION_UNIT_PRICE_MONTHLY_USD,
  CLOUD_SEAT_UNIT_PRICE_MONTHLY_USD,
  USAGE_UNIT_ORDER,
  hasHostedFullAccess,
  overageBillingConfigured,
} from "@/lib/billing/plans";
import { firstMonthOfferAvailable } from "@/lib/billing/first-month-offer";
import { hasPreviewAccess, isPreviewPractice } from "@/lib/billing/preview";
import { BILLING_CADENCES, CLOUD_BILLING_OPTIONS } from "@/lib/billing/catalog";
import { practiceUsageSummary } from "@/lib/billing/usage";
import { usageBannerMessage } from "@/lib/billing/usage-warnings";
import {
  countBillableLocationsAndSeats,
  readBillingSyncState,
  type BillingSyncState,
} from "@/lib/billing/subscription-sync";
import { appBaseUrl } from "@/lib/app-url";
import {
  checkoutBillingAccount,
  newSubscriptionBillingAccount,
  subscriptionBillingAccount,
  type SubscriptionBillingAccount,
} from "@/lib/billing/stripe-accounts";
import { billingContactEmail } from "@/lib/billing/contact";
import { RECOVERY_HOLD_BLOCK_MESSAGE } from "@/lib/recovery-hold";

const adminProcedure = protectedProcedure.use(requireRole("admin"));

function activePracticeWhere(practiceId: string) {
  return and(eq(practices.id, practiceId), isNull(practices.deletedAt));
}

const HOUR_MS = 60 * 60 * 1000;

/**
 * Checkout refuses a trial end less than 48 hours away. Late in a trial, give
 * the clinic those hours instead of an error. Rounding up to the hour leaves
 * time to open Checkout and keeps two clicks identical.
 */
function checkoutTrialEnd(trialEndsAt: Date | string): Date {
  const earliest = Date.now() + 48 * HOUR_MS + 5 * 60 * 1000;
  return new Date(
    Math.max(
      new Date(trialEndsAt).getTime(),
      Math.ceil(earliest / HOUR_MS) * HOUR_MS,
    ),
  );
}

function practiceNotFound(): TRPCError {
  return new TRPCError({ code: "NOT_FOUND", message: "Practice not found" });
}

/** Whether a tier can be bought self-serve (Stripe price configured). */
function purchasable(tier: keyof typeof PLANS, account: SubscriptionBillingAccount): boolean {
  if (tier !== "cloud") return false;
  return cloudLocationPriceIds(account).length > 0;
}

export const subscriptionRouter = createRouter({
  /**
   * Usage at or past 80% of an allowance or trial cap, for the in-app banner.
   * Any signed-in staff member sees it (they are the ones using AI and
   * texting); null on self-host, where nothing is metered.
   */
  usageStatus: protectedProcedure.query(async ({ ctx }) => {
    if (!billingEnforced()) return null;
    if (ctx.user.role !== "admin" && ctx.user.practiceInPreview && previewAllotmentsEnabled()) {
      const state = await readPreviewState(ctx.db, ctx.practiceId);
      if (state) return {
        periodStart: null, periodEnd: null, trial: false, canManageBilling: false, notices: [],
        preview: { ended: state === "ended", remaining: await remainingPreviewAllotments(ctx.db, ctx.practiceId) },
      };
    }
    const summary = await practiceUsageSummary(ctx.db, ctx.practiceId);
    if (!summary) return null;
    const [clinic] = await ctx.db
      .select({ timezone: practices.timezone })
      .from(practices)
      .where(activePracticeWhere(ctx.practiceId))
      .limit(1);
    const notices = summary.units.flatMap((unit) => {
      if (unit.limit === null || unit.limit <= 0 || unit.warning === 0) return [];
      return [
        {
          unit: unit.unit,
          level: unit.warning,
          trial: unit.trial,
          message: usageBannerMessage({
            unit: unit.unit,
            level: unit.warning,
            used: unit.used,
            limit: unit.limit,
            trial: unit.trial,
            periodEnd: summary.period.end,
            timeZone: clinic?.timezone,
          }),
        },
      ];
    });
    return {
      periodStart: summary.period.start.toISOString(),
      periodEnd: summary.period.end.toISOString(),
      trial: summary.trial,
      canManageBilling: ctx.user.role === "admin",
      notices,
    };
  }),

  /** Current plan + status, plus the catalog for display. */
  get: adminProcedure.query(async ({ ctx }) => {
    const [practice] = await ctx.db
      .select({
        tier: practices.subscriptionTier,
        billingStatus: practices.billingStatus,
        trialEndsAt: practices.trialEndsAt,
        timezone: practices.timezone,
        stripeCustomerId: practices.stripeCustomerId,
        stripeBillingAccount: practices.stripeBillingAccount,
        stripeSubscriptionId: practices.stripeSubscriptionId,
        previewEndsAt: practices.previewEndsAt,
      })
      .from(practices)
      .where(activePracticeWhere(ctx.practiceId))
      .limit(1);

    if (!practice) {
      throw practiceNotFound();
    }

    const billingAccount = checkoutBillingAccount(practice);
    const enforced = billingEnforced();
    let counts = await countBillableLocationsAndSeats(ctx.db, ctx.practiceId);
    let billingSync: BillingSyncState | null = await readBillingSyncState(
      ctx.db,
      ctx.practiceId
    );
    // Usage only exists on the hosted service (self-host never meters).
    const usageSummary = enforced
      ? await practiceUsageSummary(ctx.db, ctx.practiceId, {
          fallbackLocationCount: counts.locationCount,
        })
      : null;

    return {
      tier: practice.tier ?? "free",
      billingStatus: practice.billingStatus ?? "none",
      trialEndsAt: practice.trialEndsAt ?? null,
      timezone: practice.timezone ?? null,
      hasBillingAccount: !!practice.stripeCustomerId,
      hasSubscription: !!practice.stripeSubscriptionId,
      billingEnforced: enforced,
      hasFullAccess: hasHostedFullAccess(
        practice.tier,
        practice.billingStatus,
        practice.trialEndsAt
      ),
      // Preview before card: set to the window's end while no trial exists.
      previewEndsAt:
        enforced && isPreviewPractice(practice) ? practice.previewEndsAt : null,
      previewRemaining: allottedPreviewState(practice) ? await remainingPreviewAllotments(ctx.db, ctx.practiceId) : null,
      previewActive: enforced && hasPreviewAccess(practice),
      firstMonthOffer: enforced && firstMonthOfferAvailable(practice),
      locationCount: counts.locationCount,
      billableSeatCount: counts.billableSeatCount,
      locationUnitPriceMonthlyUsd: CLOUD_LOCATION_UNIT_PRICE_MONTHLY_USD,
      seatUnitPriceMonthlyUsd: CLOUD_SEAT_UNIT_PRICE_MONTHLY_USD,
      estimatedMonthlyBase: estimatedCloudBaseMonthlyUsd(
        counts.locationCount,
        counts.billableSeatCount
      ),
      estimatedAnnualBase: estimatedCloudBaseAnnualUsd(
        counts.locationCount,
        counts.billableSeatCount,
      ),
      annualLocationUnitPriceUsd: CLOUD_LOCATION_UNIT_PRICE_ANNUAL_USD,
      currentBillingCadence: billingSync?.billingCadence ?? null,
      billingOptions: CLOUD_BILLING_OPTIONS.map((option) => ({
        ...option,
        totalUsd:
          option.cadence === "year"
            ? estimatedCloudBaseAnnualUsd(
                counts.locationCount,
                counts.billableSeatCount,
              )
            : estimatedCloudBaseMonthlyUsd(
                counts.locationCount,
                counts.billableSeatCount,
              ),
        purchasable: !!cloudCheckoutPriceIds(option.cadence, billingAccount).locationPriceId,
      })),
      billingSyncStatus: billingSync,
      usage: usageSummary
        ? {
            periodStart: usageSummary.period.start.toISOString(),
            periodEnd: usageSummary.period.end.toISOString(),
            trial: usageSummary.trial,
            overageBilled: usageSummary.overageBilled,
            units: usageSummary.units,
          }
        : null,
      plans: PLAN_ORDER.map((t) => {
        const p = PLANS[t];
        const overagePriced = overageBillingConfigured(billingAccount);
        return {
          tier: p.tier,
          name: p.name,
          locationUnitPriceMonthlyUsd: p.locationUnitPriceMonthlyUsd,
          seatUnitPriceMonthlyUsd: p.seatUnitPriceMonthlyUsd,
          blurb: p.blurb,
          features: p.features,
          seatLimit: p.seatLimit,
          locationLimit: p.locationLimit,
          usage: p.usage
            ? USAGE_UNIT_ORDER.map((unit) => ({
                unit,
                label: p.usage![unit].label,
                noun: p.usage![unit].noun,
                includedPerLocation: p.usage![unit].includedPerLocation,
                // No overage price is quoted until Stripe can charge it.
                overagePriceUsd: overagePriced
                  ? p.usage![unit].overagePriceUsd
                  : null,
              }))
            : null,
          selfServe: p.selfServe,
          purchasable: purchasable(t, billingAccount),
        };
      }),
    };
  }),

  /** Start a Stripe Checkout for the self-serve Cloud plan. */
  createCheckout: adminProcedure
    .input(
      z.object({
        tier: z.enum(["cloud"]).default("cloud"),
        billingCadence: z.enum(BILLING_CADENCES).default("month"),
        // Keep the two legacy destinations and accept allowlisted workspace paths during rollout.
        returnTo: z.string().refine(value => value === "settings" || value === "setup" || (previewAllotmentsEnabled() && isCheckoutReturnPath(value)), "Invalid checkout return path").default("settings"),
      })
    )
    .mutation(async ({ ctx, input }) => {
      const plan = PLANS[input.tier];
      // A clinic that has never been billed joins the account for new clinics.
      // That account's webhook only accepts clinics saved with it, so save it
      // before Checkout opens. This runs ahead of the shared lock below, or two
      // clicks at once would each hold that lock and wait on the other.
      const newAccount = newSubscriptionBillingAccount();
      if (newAccount !== "legacy") {
        await ctx.db
          .update(practices)
          .set({ stripeBillingAccount: newAccount })
          .where(
            and(
              activePracticeWhere(ctx.practiceId),
              isNull(practices.stripeBillingAccount),
              isNull(practices.stripeCustomerId),
              isNull(practices.stripeSubscriptionId),
              eq(practices.recoveryHold, false),
            ),
          );
      }
      const [practice] = await ctx.db
        .select({
          stripeCustomerId: practices.stripeCustomerId,
          stripeBillingAccount: practices.stripeBillingAccount,
          stripeSubscriptionId: practices.stripeSubscriptionId,
          email: practices.email,
          billingStatus: practices.billingStatus,
          trialEndsAt: practices.trialEndsAt,
          recoveryHold: practices.recoveryHold,
        })
        .from(practices)
        .where(activePracticeWhere(ctx.practiceId))
        .limit(1)
        .for("share", { of: practices });

      if (!practice) {
        throw practiceNotFound();
      }
      if (practice.recoveryHold) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: RECOVERY_HOLD_BLOCK_MESSAGE,
        });
      }

      // A completed Checkout already owns the subscription lifecycle. Starting
      // another Checkout for the same practice can create a second Stripe
      // subscription that charges alongside the first when its trial ends.
      // Terminal subscription webhooks clear this id, so any stored id is the
      // server-side signal to manage the existing subscription instead.
      if (practice.stripeSubscriptionId) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message:
            "A subscription is already connected. Manage it from Plan & Billing.",
        });
      }

      const billingAccount = subscriptionBillingAccount(practice.stripeBillingAccount);
      const { locationPriceId } = cloudCheckoutPriceIds(input.billingCadence, billingAccount);
      if (!plan.selfServe || !locationPriceId) {
        throw new TRPCError({ code: "PRECONDITION_FAILED", message: "This plan isn't available for checkout yet." });
      }
      const counts = await countBillableLocationsAndSeats(ctx.db, ctx.practiceId);

      const base = appBaseUrl();
      const now = new Date();
      const activeTrialEnd =
        practice.billingStatus === "trialing" &&
        practice.trialEndsAt &&
        new Date(practice.trialEndsAt).getTime() > now.getTime()
          ? checkoutTrialEnd(practice.trialEndsAt)
          : null;
      // Checkout carries only the per-location licensed item so the clinic
      // sees one clean product. The metered overage items (AI + SMS) are
      // attached to the subscription server-side after creation
      // (syncPracticeSubscriptionQuantities), not shown at checkout.
      const lineItems: Array<{
        priceId: string;
        quantity?: number;
        metered?: boolean;
      }> = [{ priceId: locationPriceId, quantity: counts.locationCount }];
      const customerEmail =
        billingContactEmail(practice.email) ??
        billingContactEmail(ctx.session.user.email);
      const returnUrl = (outcome: "success" | "cancelled") => {
        if (input.returnTo === "setup") return `${base}/?setup=resume&checkout=${outcome}`;
        if (input.returnTo === "settings") return `${base}/settings?tab=billing&checkout=${outcome}&plan=${input.billingCadence}`;
        // The clinic returns to the page it started from, marked so the
        // return is counted once and the page knows Checkout just ran.
        const separator = input.returnTo.includes("?") ? "&" : "?";
        return `${base}${input.returnTo}${separator}checkout=${outcome}&from=preview`;
      };
      const result = await createSubscriptionCheckoutSession({
        lineItems,
        practiceId: ctx.practiceId,
        customerId: practice.stripeCustomerId ?? undefined,
        ...(billingAccount === "openvpm" ? { billingAccount } : {}),
        customerEmail,
        trialEnd: activeTrialEnd,
        firstMonthOffer:
          input.billingCadence === "month" &&
          firstMonthOfferAvailable(practice, now),
        billingCadence: input.billingCadence,
        source: "settings",
        successUrl: returnUrl("success"),
        cancelUrl: returnUrl("cancelled"),
      });
      const checkoutUrl = result?.url;
      if (!isSafeCheckoutRedirectUrl(checkoutUrl)) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: "Billing is not configured on this server.",
        });
      }
      return { url: checkoutUrl };
    }),

  /** Open the Stripe Billing Portal to manage/cancel an existing subscription. */
  openBillingPortal: adminProcedure.mutation(async ({ ctx }) => {
    const [practice] = await ctx.db
      .select({
        stripeCustomerId: practices.stripeCustomerId,
        stripeBillingAccount: practices.stripeBillingAccount,
        recoveryHold: practices.recoveryHold,
      })
      .from(practices)
      .where(activePracticeWhere(ctx.practiceId))
      .limit(1)
      .for("share", { of: practices });

    if (!practice) {
      throw practiceNotFound();
    }
    if (practice.recoveryHold) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: RECOVERY_HOLD_BLOCK_MESSAGE,
      });
    }

    if (!practice.stripeCustomerId) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: "No billing account yet — start a plan first.",
      });
    }

    const billingAccount = subscriptionBillingAccount(practice.stripeBillingAccount);
    const result = await createBillingPortalSession({
      customerId: practice.stripeCustomerId,
      ...(billingAccount === "openvpm" ? { billingAccount } : {}),
      returnUrl: `${appBaseUrl()}/settings?tab=billing`,
    });
    const portalUrl = result?.url;
    if (!isSafeCheckoutRedirectUrl(portalUrl)) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: "Billing is not configured on this server.",
      });
    }
    return { url: portalUrl };
  }),
});
