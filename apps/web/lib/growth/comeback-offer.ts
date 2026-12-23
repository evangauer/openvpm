import { sql } from "drizzle-orm";
import { db, type Database } from "@openpims/db/client";
import type { ComebackOfferAudience } from "@openpims/email";
import { firstMonthOfferAvailable } from "@/lib/billing/first-month-offer";
import { rowsFromExecute } from "@/lib/db/execute-rows";
import { sendComebackOfferEmail } from "@/lib/email";
import { sendOptionalPlatformEmail } from "@/lib/email-lifecycle";
import { withSystem } from "@/lib/tenant-db";
import {
  CHECKOUT_RECOVERY_DEDUPE_BASE,
  CHECKOUT_RECOVERY_MAX_EMAILS,
} from "./checkout-recovery";
import {
  TRIAL_WINBACK_DEDUPE_BASE,
  TRIAL_WINBACK_MAX_EMAILS,
} from "./customer-lifecycle";
import { practiceUsageByIds } from "./practice-usage";

/**
 * One email, once, to clinics that left without subscribing before the low
 * first month existed. Unlike the other lifecycle emails it looks back, so it
 * starts on dates rather than on something a clinic does: the first date is
 * for trial clinics that added their own clients and visits, the second for
 * everyone else. Leaving the second blank holds those emails.
 */
export const COMEBACK_OFFER_ACTIVE_AT_ENV = "COMEBACK_OFFER_ACTIVE_AT";
export const COMEBACK_OFFER_OTHERS_AT_ENV = "COMEBACK_OFFER_OTHERS_AT";
export const COMEBACK_OFFER_DEDUPE_BASE = "lc:comeback-offer:v1:";

const DAY_MS = 24 * 60 * 60 * 1000;

/** The regular follow-ups stop within 30 days, so nobody gets both. */
const MIN_DAYS_AWAY = 30;
/** Each group's email goes out in the two weeks after its date, never later. */
const SEND_WINDOW_DAYS = 14;
/**
 * The job runs once a day, so a long list goes out over several days. Email
 * providers can cap an account's daily sends, and password resets need room too.
 */
const RUN_LIMIT = 40;
/** A short pause between sends, to stay under the provider's rate limit. */
const SEND_GAP_MS = 600;

/** The role guides came first, then visit forms. Both are new to earlier clinics. */
const ROLE_GUIDES_AT = new Date("2026-11-03T00:00:00Z");

export interface ComebackOfferConfig {
  activeAt: Date;
  othersAt: Date | null;
}

function envDate(name: string): Date | null {
  const date = new Date(process.env[name]?.trim() ?? "");
  return Number.isNaN(date.getTime()) ? null : date;
}

/** Off unless the first date is set. */
export function comebackOfferConfig(): ComebackOfferConfig | null {
  const activeAt = envDate(COMEBACK_OFFER_ACTIVE_AT_ENV);
  return (
    activeAt && { activeAt, othersAt: envDate(COMEBACK_OFFER_OTHERS_AT_ENV) }
  );
}

export function comebackOfferSending(
  audience: ComebackOfferAudience,
  config: ComebackOfferConfig,
  now: Date,
): boolean {
  const from = audience === "active" ? config.activeAt : config.othersAt;
  if (!from) return false;
  const age = now.getTime() - from.getTime();
  return age >= 0 && age < SEND_WINDOW_DAYS * DAY_MS;
}

export interface EarlierClinic {
  practiceId: string;
  practiceName: string;
  billingStatus: string;
  trialEndsAt: Date | string | null;
  createdAt: Date | string;
  stripeCustomerId: string | null;
  adminEmail: string;
  adminName: string | null;
  adminVerified: boolean;
  selfHost: boolean;
  /** Told us why they stopped, and was told what happens next. */
  answered: boolean;
  /** An earlier email said it was the last one. */
  hadLastNote: boolean;
  /** Already has this email, or an attempt at it. */
  emailed: boolean;
}

export type LeftOutReason =
  | "no_offer"
  | "self_host"
  | "answered"
  | "had_last_note"
  | "unverified";

/** Why a clinic should not get this email, or null when it should. */
export function comebackOfferLeftOut(
  clinic: EarlierClinic,
  now: Date,
): LeftOutReason | null {
  // The same rule Checkout uses, so the email never promises a price the
  // clinic would not get.
  if (!firstMonthOfferAvailable(clinic, now)) return "no_offer";
  if (clinic.selfHost) return "self_host";
  if (clinic.answered) return "answered";
  if (clinic.hadLastNote) return "had_last_note";
  // Someone who never got in may have typed another person's address.
  if (!clinic.trialEndsAt && !clinic.adminVerified) return "unverified";
  return null;
}

/** When the clinic was last here: its trial's end, or the day it signed up. */
function lastHereAt(clinic: EarlierClinic): Date {
  return new Date(clinic.trialEndsAt ?? clinic.createdAt);
}

export function timeAway(lastHere: Date, now: Date): string {
  const years = now.getUTCFullYear() - lastHere.getUTCFullYear();
  if (years <= 0) return "earlier this year";
  return years === 1 ? "last year" : "a while back";
}

/** Clinics that left without subscribing, or one of them to check again. */
async function earlierClinics(
  tx: Database,
  config: ComebackOfferConfig,
  practiceId?: string,
): Promise<EarlierClinic[]> {
  const leftBy = new Date(
    config.activeAt.getTime() - MIN_DAYS_AWAY * DAY_MS,
  ).toISOString();
  const sentEmail = (key: ReturnType<typeof sql>) => sql`exists (
    select 1 from communications c
    where c.practice_id = p.id and c.dedupe_key = ${key}
  )`;
  return rowsFromExecute<EarlierClinic>(
    await tx.execute(sql`
      select p.id as "practiceId", p.name as "practiceName",
        p.billing_status as "billingStatus",
        p.trial_ends_at as "trialEndsAt",
        p.created_at as "createdAt",
        p.stripe_customer_id as "stripeCustomerId",
        admin.email as "adminEmail", admin.name as "adminName",
        admin.email_verified_at is not null as "adminVerified",
        coalesce(p.settings -> 'onboardingState' ->> 'onboardingIntent', '')
          = 'self_host' as "selfHost",
        nullif(p.settings -> 'growthLead' ->> 'stopReasonAt', '')
          is not null as "answered",
        (
          ${sentEmail(sql`${CHECKOUT_RECOVERY_DEDUPE_BASE} || p.id::text || ${`:${CHECKOUT_RECOVERY_MAX_EMAILS}`}`)}
          or ${sentEmail(sql`${TRIAL_WINBACK_DEDUPE_BASE} || p.id::text || ${`:${TRIAL_WINBACK_MAX_EMAILS}`}`)}
        ) as "hadLastNote",
        ${sentEmail(sql`${COMEBACK_OFFER_DEDUPE_BASE} || p.id::text`)}
          as "emailed"
      from practices p
      join lateral (
        select u.email, u.name, u.email_verified_at
        from users u
        where u.practice_id = p.id
          and u.role = 'admin'
          and u.deleted_at is null
        order by u.created_at, u.id
        limit 1
      ) admin on true
      where p.deleted_at is null
        and p.recovery_hold = false
        and p.settings ->> 'analyticsExcluded' is distinct from 'true'
        and p.stripe_customer_id is null
        and p.stripe_subscription_id is null
        and (
          (p.billing_status = 'trialing'
            and p.trial_ends_at <= ${leftBy}::timestamptz)
          or (p.billing_status = 'none'
            and p.trial_ends_at is null
            and p.created_at <= ${leftBy}::timestamptz)
        )
        ${practiceId ? sql`and p.id = ${practiceId}::uuid` : sql``}
      order by p.created_at, p.id
    `),
  );
}

/** Sort each clinic by how far it got. Sample data never counts. */
async function withAudience(clinics: EarlierClinic[]) {
  const trials = clinics.filter((clinic) => clinic.trialEndsAt);
  const usage = await withSystem(db, (tx) =>
    practiceUsageByIds(
      tx,
      trials.map((clinic) => clinic.practiceId),
    ),
  );
  return clinics.map((clinic) => {
    const own = usage.get(clinic.practiceId);
    const audience: ComebackOfferAudience = !clinic.trialEndsAt
      ? "registered"
      : own && own.clients > 0 && own.appointments > 0
        ? "active"
        : "tried";
    return { clinic, audience };
  });
}

/** How the emails did so far, across every run. */
async function comebackOfferResults() {
  const [row] = rowsFromExecute<Record<string, number>>(
    await withSystem(db, (tx) =>
      tx.execute(sql`
        select
          count(*)::int as "emailed",
          count(*) filter (where c.status = 'delivered')::int as "delivered",
          count(*) filter (where c.status = 'failed')::int as "failed",
          count(*) filter (where p.stripe_subscription_id is not null)::int
            as "subscribed"
        from communications c
        join practices p on p.id = c.practice_id
        where c.dedupe_key like ${`${COMEBACK_OFFER_DEDUPE_BASE}%`}
      `),
    ),
  );
  return row;
}

function countBy(values: string[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const value of values) counts[value] = (counts[value] ?? 0) + 1;
  return counts;
}

export async function sendComebackOffers(now: Date, limit = RUN_LIMIT) {
  const tally = {
    candidates: 0,
    sent: 0,
    deduped: 0,
    suppressed: 0,
    failed: 0,
    skipped: 0,
  };
  const config = comebackOfferConfig();
  if (!config) return tally;

  const leftOut: LeftOutReason[] = [];
  const eligible: EarlierClinic[] = [];
  for (const clinic of await withSystem(db, (tx) =>
    earlierClinics(tx, config),
  )) {
    if (clinic.emailed) continue;
    const reason = comebackOfferLeftOut(clinic, now);
    if (reason) leftOut.push(reason);
    else eligible.push(clinic);
  }
  const waiting = await withAudience(eligible);
  const due = waiting.filter(({ audience }) =>
    comebackOfferSending(audience, config, now),
  );
  tally.candidates = due.length;

  for (const [index, { clinic, audience }] of due.entries()) {
    // Only real attempts count, so people who opted out never hold up the rest.
    if (tally.sent + tally.failed >= limit) break;
    if (index > 0) {
      await new Promise((resolve) => setTimeout(resolve, SEND_GAP_MS));
    }
    const dedupeKey = `${COMEBACK_OFFER_DEDUPE_BASE}${clinic.practiceId}`;
    const lastHere = lastHereAt(clinic);
    const outcome = await sendOptionalPlatformEmail({
      practiceId: clinic.practiceId,
      to: clinic.adminEmail,
      emailType: "comeback-offer",
      dedupeKey,
      retryOnFail: true,
      stillEligible: async (tx) => {
        const [current] = await earlierClinics(tx, config, clinic.practiceId);
        return (
          current?.adminEmail === clinic.adminEmail &&
          comebackOfferLeftOut(current, now) === null
        );
      },
      send: () =>
        sendComebackOfferEmail({
          to: clinic.adminEmail,
          practiceName: clinic.practiceName,
          adminName: clinic.adminName,
          audience,
          when: timeAway(lastHere, now),
          newSinceThen: lastHere < ROLE_GUIDES_AT,
          idempotencyKey: dedupeKey,
        }),
    });
    if (outcome.sent) tally.sent++;
    else if (outcome.suppressed) tally.suppressed++;
    else if (outcome.deduped) tally.deduped++;
    else tally.failed++;
  }

  // Counts only, so the plan and the result can be read from the logs.
  console.info(
    "[comeback-offer]",
    JSON.stringify({
      waiting: countBy(waiting.map(({ audience }) => audience)),
      leftOut: countBy(leftOut),
      thisRun: tally,
      allRuns: await comebackOfferResults(),
    }),
  );
  return tally;
}
