import {
  and,
  asc,
  eq,
  gt,
  inArray,
  isNotNull,
  isNull,
  lte,
  sql,
} from "drizzle-orm";
import { db, type Database } from "@openpims/db/client";
import { practices } from "@openpims/db";
import { alertOps } from "@/lib/alerts";
import { sendFirstMonthRenewalEmail } from "@/lib/email";
import { sendLifecycleEmail } from "@/lib/email-lifecycle";
import { subscriptionStripe } from "@/lib/stripe";
import { withSystem } from "@/lib/tenant-db";
import { billingContactEmail } from "./contact";
import {
  firstMonthRenewal,
  renewalTerms,
  type FirstMonthRenewal,
} from "./first-month-offer";
import { subscriptionBillingAccount } from "./stripe-accounts";

const HOUR_MS = 60 * 60 * 1000;

/**
 * Two notices before a low first month renews at the regular price. Visa wants
 * one at least 7 days ahead, Mastercard one between 3 and 7 days ahead. The job
 * runs once a day, so each window opens a day and a few hours early.
 */
const NOTICES = [
  { key: "t-3", opensHoursBefore: 4 * 24 + 6 },
  { key: "t-7", opensHoursBefore: 8 * 24 + 6 },
] as const;

export type RenewalNotice = (typeof NOTICES)[number]["key"];

const FIRST_NOTICE_HOURS = Math.max(...NOTICES.map((n) => n.opensHoursBefore));

/** Statuses Stripe still charges at renewal. */
const RENEWING_STATUSES = ["active", "past_due"];

/** Which notice is due, or null when the renewal is too far off or has passed. */
export function renewalNoticeDue(renewsAt: Date, now: Date): RenewalNotice | null {
  const hoursLeft = (renewsAt.getTime() - now.getTime()) / HOUR_MS;
  if (hoursLeft <= 0) return null;
  return NOTICES.find((n) => hoursLeft <= n.opensHoursBefore)?.key ?? null;
}

/**
 * A clinic gets the offer once, so each notice goes out once. The amount is
 * part of the key: when a location is added or closed after a notice, the next
 * daily run sends the new amount.
 */
export function renewalNoticeDedupeKey(
  practiceId: string,
  notice: RenewalNotice,
  amountCents: number,
): string {
  return `lc:first-month-renewal:v1:${practiceId}:${notice}:${amountCents}`;
}

export interface RenewalNoticeResult {
  candidates: number;
  sent: number;
  deduped: number;
  suppressed: number;
  failed: number;
  skipped: number;
}

/**
 * Tell clinics in their first month what the first regular charge is and how
 * to stop it. Stripe is read for each one, because the clinic can cancel or
 * add a location there right up to the renewal.
 */
export async function sendFirstMonthRenewalNotices(
  now: Date,
): Promise<RenewalNoticeResult> {
  const clinics = await renewingClinics(now);
  const result: RenewalNoticeResult = {
    candidates: clinics.length,
    sent: 0,
    deduped: 0,
    suppressed: 0,
    failed: 0,
    skipped: 0,
  };
  let unreadable = 0;

  for (const clinic of clinics) {
    let renewal: FirstMonthRenewal | null;
    try {
      renewal = await readRenewal(clinic);
    } catch (error) {
      console.error("[first-month-renewal] Stripe lookup failed", clinic.id, error);
      result.failed++;
      unreadable++;
      continue;
    }

    const to = billingContactEmail(clinic.email);
    const notice = renewal && renewalNoticeDue(renewal.renewsAt, now);
    if (!renewal || !notice || !to) {
      result.skipped++;
      continue;
    }

    const terms = renewalTerms(renewal, clinic.timezone);
    const dedupeKey = renewalNoticeDedupeKey(
      clinic.id,
      notice,
      renewal.amountCents,
    );
    const outcome = await sendLifecycleEmail({
      practiceId: clinic.id,
      to,
      emailType: "first-month-renewal",
      dedupeKey,
      // A billing notice, not marketing: an unsubscribe must not hide a charge.
      category: "transactional",
      retryOnFail: true,
      stillEligible: (tx) => stillRenewing(tx, clinic, to),
      send: () =>
        sendFirstMonthRenewalEmail({
          to,
          practiceName: clinic.name,
          renewal: terms,
          finalReminder: notice === "t-3",
          idempotencyKey: dedupeKey,
        }),
    });
    if (outcome.sent) result.sent++;
    else if (outcome.suppressed) result.suppressed++;
    else if (outcome.deduped) result.deduped++;
    else result.failed++;
  }

  if (unreadable > 0) {
    await alertOps(
      "First-month renewal notices not sent",
      `Could not read ${unreadable} subscription(s) from Stripe. The next daily run tries again.`,
    );
  }
  return result;
}

type RenewingClinic = Awaited<ReturnType<typeof renewingClinics>>[number];

function renewingClinics(now: Date) {
  return withSystem(db, (tx) =>
    tx
      .select({
        id: practices.id,
        name: practices.name,
        email: practices.email,
        timezone: practices.timezone,
        stripeSubscriptionId: practices.stripeSubscriptionId,
        stripeBillingAccount: practices.stripeBillingAccount,
      })
      .from(practices)
      .where(
        and(
          inArray(practices.billingStatus, RENEWING_STATUSES),
          eq(practices.billingCadence, "month"),
          isNotNull(practices.stripeSubscriptionId),
          gt(practices.billingPeriodEnd, now),
          lte(
            practices.billingPeriodEnd,
            new Date(now.getTime() + FIRST_NOTICE_HOURS * HOUR_MS),
          ),
          eq(practices.recoveryHold, false),
          isNull(practices.deletedAt),
          // Clinics that paid before this period are past their first month,
          // so long-time subscribers never need a Stripe lookup.
          sql`not exists (
            select 1
            from practice_conversion_milestones pcm
            where pcm.practice_id = ${practices.id}
              and pcm.milestone = 'first_positive_payment'
              and pcm.occurred_at < ${practices.billingPeriodStart} - interval '1 day'
          )`,
        ),
      )
      .orderBy(asc(practices.billingPeriodEnd)),
  );
}

async function readRenewal(
  clinic: RenewingClinic,
): Promise<FirstMonthRenewal | null> {
  const account = subscriptionBillingAccount(clinic.stripeBillingAccount);
  const stripe = subscriptionStripe(account);
  if (!stripe) throw new Error(`No Stripe key for the ${account} account.`);
  return firstMonthRenewal(
    await stripe.subscriptions.retrieve(clinic.stripeSubscriptionId!),
    account,
  );
}

/** Recheck under the send lock: the clinic may have canceled or moved email. */
async function stillRenewing(
  tx: Database,
  clinic: RenewingClinic,
  to: string,
): Promise<boolean> {
  const [current] = await tx
    .select({ email: practices.email })
    .from(practices)
    .where(
      and(
        eq(practices.id, clinic.id),
        eq(practices.stripeSubscriptionId, clinic.stripeSubscriptionId!),
        inArray(practices.billingStatus, RENEWING_STATUSES),
        eq(practices.recoveryHold, false),
        isNull(practices.deletedAt),
      ),
    )
    .limit(1);
  return billingContactEmail(current?.email) === to;
}
