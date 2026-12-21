import { sql } from "drizzle-orm";
import type { Database } from "@openpims/db/client";
import { withSystem } from "@/lib/tenant-db";

/**
 * Canonical practice conversion funnel.
 *
 * - signup: a practice created inside the window (soft-deleted and explicitly
 *   analytics-excluded internal/test practices are excluded).
 * - reached workspace: the clinic used its workspace with access (a trial,
 *   subscription, or preview). Proven by the first-open marker, a completed
 *   setup wizard, a real client or appointment, or activation; all of them
 *   need access, so a clinic that stopped at the card never counts.
 *   Registration alone does not.
 * - activated: exact, repairable milestone projected from the first real
 *   client and first real appointment creation timestamps.
 * - first visit completed: a real appointment has a completed visit_closeout.
 *   This is the durable clinic-use signal because closeout constraints require
 *   finalized clinical handoff plus an attributable charge disposition.
 * - payment method collected: signed subscription Checkout completion created
 *   with payment_method_collection=always.
 * - first positive payment: signed subscription invoice.payment_succeeded with
 *   amount_paid > 0. Current subscription state is reported separately.
 *
 * Shared by the platform-admin tRPC query and the weekly digest cron so both
 * always report the same numbers.
 */

const DAY_MS = 24 * 60 * 60 * 1000;

export interface ActivationFunnelWeek {
  /** ISO date (YYYY-MM-DD) of the Monday the week starts on. */
  weekStart: string;
  signups: number;
  reachedWorkspace: number;
  setupCompleted: number;
  activated: number;
  firstVisitCompleted: number;
  paymentMethodCollected: number;
  firstPositivePayment: number;
  currentlyActive: number;
}

export interface ActivationFunnelDataQuality {
  confirmedUsSignups: number;
  confirmedNonUsSignups: number;
  unknownJurisdictionSignups: number;
  legacyBusinessStageRows: number;
  unknownPaymentMethodPractices: number;
  unknownPositivePaymentPractices: number;
  missingRegistrationMilestones: number;
  missingActivationMilestones: number;
  unprojectedStripeEvidence: number;
  unmappedStripeEvidence: number;
}

export interface FirstVisitBillingConversion {
  /** First real visits in the window that are at least 72 hours old. */
  maturedFirstVisits: number;
  /** Billing was already connected at or before the first real visit. */
  alreadyConnectedAtVisit: number;
  /** Matured first visits where billing was not connected at visit time. */
  opportunities: number;
  convertedWithin24Hours: number;
  convertedWithin72Hours: number;
  conversionWithin24HoursRate: number;
  conversionWithin72HoursRate: number;
}

export interface ActivationFunnelTotals {
  signups: number;
  reachedWorkspace: number;
  setupCompleted: number;
  activated: number;
  firstVisitCompleted: number;
  paymentMethodCollected: number;
  firstPositivePayment: number;
  currentlyActive: number;
  /** reachedWorkspace / signups; 0 when there are no signups. */
  reachedWorkspaceRate: number;
  /** setupCompleted / signups; 0 when there are no signups. */
  setupCompletionRate: number;
  /** activated / signups; 0 when there are no signups. */
  activationRate: number;
  /** firstVisitCompleted / signups; 0 when there are no signups. */
  firstVisitCompletionRate: number;
  /** paymentMethodCollected / signups; billing may be connected before product activation. */
  paymentMethodRate: number;
  /** firstPositivePayment / paymentMethodCollected. */
  positivePaymentRate: number;
  /** currently active subscription / signups; a current-state metric only. */
  currentlyActiveRate: number;
}

export type ActivationFunnelJurisdictionCohort =
  | "confirmedUs"
  | "confirmedNonUs"
  | "unknown";

/**
 * Arms of the preview-before-card signup experiment. `unassigned` covers
 * signups made while no preview share was configured.
 */
export type ActivationFunnelSignupArm = "preview" | "control" | "unassigned";

export interface ActivationFunnel {
  days: number;
  weeks: ActivationFunnelWeek[];
  /** Registered clinics by their last verified step before activation. */
  stalls: {
    beforeWorkspaceNoCard: number;
    beforeWorkspaceWithCard: number;
    workspaceNoClient: number;
    clientNoAppointment: number;
    pendingActivation: number;
  };
  totals: ActivationFunnelTotals;
  jurisdictionCohorts: Record<
    ActivationFunnelJurisdictionCohort,
    ActivationFunnelTotals
  >;
  /** The same funnel split by preview-before-card experiment arm. */
  signupArms: Record<ActivationFunnelSignupArm, ActivationFunnelTotals>;
  dataQuality: ActivationFunnelDataQuality;
  firstVisitBillingConversion: FirstVisitBillingConversion;
}

/** Rate guarded against divide-by-zero: no signups means a 0 rate, not NaN. */
export function funnelRate(part: number, whole: number): number {
  return whole > 0 ? part / whole : 0;
}

interface FunnelRow {
  beforeWorkspaceNoCard: number | string;
  beforeWorkspaceWithCard: number | string;
  workspaceNoClient: number | string;
  clientNoAppointment: number | string;
  pendingActivation: number | string;
  weekStart: string;
  jurisdictionCohort?: string;
  signupArm?: string;
  signups: number | string;
  reachedWorkspace: number | string;
  setupCompleted: number | string;
  activated: number | string;
  firstVisitCompleted: number | string;
  paymentMethodCollected: number | string;
  firstPositivePayment: number | string;
  currentlyActive: number | string;
}

interface DataQualityRow {
  legacyBusinessStageRows: number | string;
  unknownPaymentMethodPractices: number | string;
  unknownPositivePaymentPractices: number | string;
  missingRegistrationMilestones: number | string;
  missingActivationMilestones: number | string;
  unprojectedStripeEvidence: number | string;
  unmappedStripeEvidence: number | string;
}

interface FirstVisitBillingRow {
  maturedFirstVisits: number | string;
  alreadyConnectedAtVisit: number | string;
  opportunities: number | string;
  convertedWithin24Hours: number | string;
  convertedWithin72Hours: number | string;
}

function rowsFromExecute<T>(result: unknown): T[] {
  if (Array.isArray(result)) return result as T[];
  const rows = (result as { rows?: unknown[] } | null)?.rows;
  return Array.isArray(rows) ? (rows as T[]) : [];
}

function emptyWeek(weekStart: string): ActivationFunnelWeek {
  return {
    weekStart,
    signups: 0,
    reachedWorkspace: 0,
    setupCompleted: 0,
    activated: 0,
    firstVisitCompleted: 0,
    paymentMethodCollected: 0,
    firstPositivePayment: 0,
    currentlyActive: 0,
  };
}

function summarizeWeeks(weeks: ActivationFunnelWeek[]): ActivationFunnelTotals {
  const signups = weeks.reduce((sum, week) => sum + week.signups, 0);
  const reachedWorkspace = weeks.reduce(
    (sum, week) => sum + week.reachedWorkspace,
    0,
  );
  const setupCompleted = weeks.reduce(
    (sum, week) => sum + week.setupCompleted,
    0,
  );
  const activated = weeks.reduce((sum, week) => sum + week.activated, 0);
  const firstVisitCompleted = weeks.reduce(
    (sum, week) => sum + week.firstVisitCompleted,
    0,
  );
  const paymentMethodCollected = weeks.reduce(
    (sum, week) => sum + week.paymentMethodCollected,
    0,
  );
  const firstPositivePayment = weeks.reduce(
    (sum, week) => sum + week.firstPositivePayment,
    0,
  );
  const currentlyActive = weeks.reduce(
    (sum, week) => sum + week.currentlyActive,
    0,
  );
  return {
    signups,
    reachedWorkspace,
    setupCompleted,
    activated,
    firstVisitCompleted,
    paymentMethodCollected,
    firstPositivePayment,
    currentlyActive,
    reachedWorkspaceRate: funnelRate(reachedWorkspace, signups),
    setupCompletionRate: funnelRate(setupCompleted, signups),
    activationRate: funnelRate(activated, signups),
    firstVisitCompletionRate: funnelRate(firstVisitCompleted, signups),
    paymentMethodRate: funnelRate(paymentMethodCollected, signups),
    positivePaymentRate: funnelRate(
      firstPositivePayment,
      paymentMethodCollected,
    ),
    currentlyActiveRate: funnelRate(currentlyActive, signups),
  };
}

function jurisdictionCohort(
  value: string | undefined,
): ActivationFunnelJurisdictionCohort {
  if (value === "confirmedUs" || value === "confirmedNonUs") return value;
  return "unknown";
}

function signupArm(value: string | undefined): ActivationFunnelSignupArm {
  if (value === "preview" || value === "control") return value;
  return "unassigned";
}

export async function computeActivationFunnel(
  db: Database,
  days: number,
): Promise<ActivationFunnel> {
  const windowStart = new Date(Date.now() - days * DAY_MS).toISOString();

  // Cross-tenant read → system context (RLS bypass), same as the admin
  // overview. One grouped aggregate query — no per-practice N+1.
  const { cohortResult, qualityResult, firstVisitBillingResult } =
    await withSystem(db, async (tx) => {
      const cohortResult = await tx.execute(sql`
      with signups as (
        select
          p.id,
          p.created_at,
          p.billing_status,
          p.settings,
          case
            when nullif(
              p.settings -> 'onboardingState' ->> 'jurisdictionSelectedAt',
              ''
            ) is not null
              and p.settings -> 'onboardingState' ->> 'jurisdictionCountry'
                = p.country
              and p.country = 'US'
              then 'confirmedUs'
            when nullif(
              p.settings -> 'onboardingState' ->> 'jurisdictionSelectedAt',
              ''
            ) is not null
              and p.settings -> 'onboardingState' ->> 'jurisdictionCountry'
                = p.country
              and p.country <> 'US'
              then 'confirmedNonUs'
            else 'unknown'
          end as jurisdiction_cohort,
          case p.settings -> 'growthExperiments' -> 'previewBeforeCard' ->> 'arm'
            when 'preview' then 'preview'
            when 'control' then 'control'
            else 'unassigned'
          end as signup_arm,
          date_trunc('week', p.created_at) as week_start
        from practices p
        where p.deleted_at is null
          and p.created_at >= ${windowStart}::timestamptz
          and p.settings ->> 'analyticsExcluded' is distinct from 'true'
      ), milestone_times as (
        select
          pcm.practice_id,
          min(pcm.occurred_at) filter (
            where pcm.milestone = 'registered'
          ) as registered_at,
          min(pcm.occurred_at) filter (
            where pcm.milestone = 'activated'
          ) as activated_at,
          min(pcm.occurred_at) filter (
            where pcm.milestone = 'payment_method_collected'
          ) as payment_method_at,
          min(pcm.occurred_at) filter (
            where pcm.milestone = 'first_positive_payment'
          ) as positive_payment_at
        from practice_conversion_milestones pcm
        join signups s on s.id = pcm.practice_id
        group by pcm.practice_id
      ), real_records as (
        select
          s.id,
          exists (
            select 1 from clients c where c.practice_id = s.id
              and not (coalesce(s.settings -> 'demoData' -> 'clientIds', '[]'::jsonb)
                @> to_jsonb(c.id::text))
          ) as has_client,
          exists (
            select 1 from appointments a where a.practice_id = s.id
              and not (coalesce(s.settings -> 'demoData' -> 'appointmentIds', '[]'::jsonb)
                @> to_jsonb(a.id::text))
          ) as has_appointment
        from signups s
      ), workspace_use as (
        select
          s.id,
          real_records.has_client,
          real_records.has_appointment,
          (
            nullif(s.settings -> 'onboardingState' ->> 'workspaceOpenedAt', '') is not null
            or nullif(s.settings ->> 'onboardingCompletedAt', '') is not null
            or real_records.has_client
            or real_records.has_appointment
            or mt.activated_at is not null
          ) as reached
        from signups s
        join real_records on real_records.id = s.id
        left join milestone_times mt on mt.practice_id = s.id
      ), progress as (
        select workspace_use.id, workspace_use.reached, case
          when mt.registered_at is null or mt.activated_at is not null then null
          when not workspace_use.reached
            then case when mt.payment_method_at is null
              then 'beforeWorkspaceNoCard' else 'beforeWorkspaceWithCard' end
          when not workspace_use.has_client then 'workspaceNoClient'
          when not workspace_use.has_appointment then 'clientNoAppointment'
          else 'pendingActivation'
        end as stage
        from workspace_use
        left join milestone_times mt on mt.practice_id = workspace_use.id
      )
      select
        to_char(s.week_start, 'YYYY-MM-DD') as "weekStart",
        s.jurisdiction_cohort as "jurisdictionCohort",
        s.signup_arm as "signupArm",
        count(*) filter (where progress.stage = 'beforeWorkspaceNoCard')::int as "beforeWorkspaceNoCard",
        count(*) filter (where progress.stage = 'beforeWorkspaceWithCard')::int as "beforeWorkspaceWithCard",
        count(*) filter (where progress.stage = 'workspaceNoClient')::int as "workspaceNoClient",
        count(*) filter (where progress.stage = 'clientNoAppointment')::int as "clientNoAppointment",
        count(*) filter (where progress.stage = 'pendingActivation')::int as "pendingActivation",
        count(*) filter (where mt.registered_at is not null)::int as "signups",
        count(*) filter (
          where mt.registered_at is not null and progress.reached
        )::int as "reachedWorkspace",
        count(*) filter (
          where mt.registered_at is not null
            and nullif(s.settings ->> 'onboardingCompletedAt', '') is not null
        )::int as "setupCompleted",
        count(*) filter (
          where mt.registered_at is not null and mt.activated_at is not null
        )::int as "activated",
        count(*) filter (
          where mt.registered_at is not null
            and exists (
            select 1
            from visit_closeouts vc
            join appointments a
              on a.id = vc.appointment_id
             and a.practice_id = s.id
             and a.deleted_at is null
            where vc.practice_id = s.id
              and vc.status = 'completed'
              and vc.deleted_at is null
              and a.created_at >= s.created_at
              and not (
                coalesce(s.settings -> 'demoData' -> 'appointmentIds', '[]'::jsonb)
                  @> to_jsonb(a.id::text)
              )
          )
        )::int as "firstVisitCompleted",
        count(*) filter (
          where mt.registered_at is not null
            and mt.payment_method_at is not null
        )::int as "paymentMethodCollected",
        count(*) filter (
          where mt.registered_at is not null
            and mt.positive_payment_at is not null
        )::int as "firstPositivePayment",
        count(*) filter (
          where mt.registered_at is not null and s.billing_status = 'active'
        )::int as "currentlyActive"
      from signups s
      join progress on progress.id = s.id
      left join milestone_times mt on mt.practice_id = s.id
      group by s.week_start, s.jurisdiction_cohort, s.signup_arm
      order by s.week_start, s.jurisdiction_cohort, s.signup_arm
    `);

      const qualityResult = await tx.execute(sql`
      with cohort as (
        select p.*
        from practices p
        where p.deleted_at is null
          and p.created_at >= ${windowStart}::timestamptz
          and p.settings ->> 'analyticsExcluded' is distinct from 'true'
      ), source_activation as (
        select p.id
        from cohort p
        where exists (
          select 1 from clients c
          where c.practice_id = p.id
            and not (
              coalesce(p.settings -> 'demoData' -> 'clientIds', '[]'::jsonb)
                @> to_jsonb(c.id::text)
            )
        ) and exists (
          select 1 from appointments a
          where a.practice_id = p.id
            and not (
              coalesce(p.settings -> 'demoData' -> 'appointmentIds', '[]'::jsonb)
                @> to_jsonb(a.id::text)
            )
        )
      )
      select
        (
          select count(*) from funnel_events fe
          join cohort p on p.id = fe.practice_id
          where fe.deleted_at is null
            and fe.event_name in ('registration', 'activation', 'card_added', 'paid')
        )::int as "legacyBusinessStageRows",
        (
          select count(*) from cohort p
          where (
            p.stripe_subscription_id is not null or exists (
              select 1 from funnel_events fe
              where fe.practice_id = p.id and fe.deleted_at is null
                and fe.event_name = 'card_added'
            )
          ) and not exists (
            select 1 from practice_conversion_milestones pcm
            where pcm.practice_id = p.id
              and pcm.milestone = 'payment_method_collected'
          )
        )::int as "unknownPaymentMethodPractices",
        (
          select count(*) from cohort p
          where (
            p.billing_status = 'active' or exists (
              select 1 from funnel_events fe
              where fe.practice_id = p.id and fe.deleted_at is null
                and fe.event_name = 'paid'
            )
          ) and not exists (
            select 1 from practice_conversion_milestones pcm
            where pcm.practice_id = p.id
              and pcm.milestone = 'first_positive_payment'
          )
        )::int as "unknownPositivePaymentPractices",
        (
          select count(*) from cohort p
          where not exists (
            select 1 from practice_conversion_milestones pcm
            where pcm.practice_id = p.id and pcm.milestone = 'registered'
          )
        )::int as "missingRegistrationMilestones",
        (
          select count(*) from source_activation sa
          where not exists (
            select 1 from practice_conversion_milestones pcm
            where pcm.practice_id = sa.id and pcm.milestone = 'activated'
          )
        )::int as "missingActivationMilestones",
        (
          select count(*) from stripe_events se
          join cohort p on p.id = se.practice_id
          where se.endpoint = 'subscription'
            and se.evidence_kind is not null
            and se.event_created_at is not null
            and not exists (
              select 1 from practice_conversion_milestones pcm
              where pcm.practice_id = se.practice_id
                and pcm.milestone = case se.evidence_kind
                  when 'subscription_checkout_completed'
                    then 'payment_method_collected'::practice_conversion_milestone
                  else 'first_positive_payment'::practice_conversion_milestone
                end
            )
        )::int as "unprojectedStripeEvidence",
        (
          select count(*) from stripe_events se
          where se.endpoint = 'subscription'
            and se.evidence_kind is not null
            and se.event_created_at >= ${windowStart}::timestamptz
            and se.practice_id is null
        )::int as "unmappedStripeEvidence"
    `);
      const firstVisitBillingResult = await tx.execute(sql`
      with eligible_practices as (
        select p.id, p.settings
        from practices p
        where p.deleted_at is null
          and p.settings ->> 'analyticsExcluded' is distinct from 'true'
      ), first_real_visits as (
        select
          p.id as practice_id,
          min(vc.completed_at) as first_visit_at
        from eligible_practices p
        join visit_closeouts vc
          on vc.practice_id = p.id
         and vc.status = 'completed'
         and vc.deleted_at is null
        join appointments a
          on a.id = vc.appointment_id
         and a.practice_id = p.id
         and a.status = 'checked_out'
         and a.deleted_at is null
        where not (
          coalesce(p.settings -> 'demoData' -> 'appointmentIds', '[]'::jsonb)
            @> to_jsonb(a.id::text)
        )
        group by p.id
      ), first_payment_methods as (
        select
          pcm.practice_id,
          min(pcm.occurred_at) as payment_method_at
        from practice_conversion_milestones pcm
        where pcm.milestone = 'payment_method_collected'
        group by pcm.practice_id
      ), mature_cohort as (
        select frv.practice_id, frv.first_visit_at, fpm.payment_method_at
        from first_real_visits frv
        left join first_payment_methods fpm on fpm.practice_id = frv.practice_id
        where frv.first_visit_at >= ${windowStart}::timestamptz
          and frv.first_visit_at <= now() - interval '72 hours'
      )
      select
        count(*)::int as "maturedFirstVisits",
        count(*) filter (
          where payment_method_at is not null
            and payment_method_at <= first_visit_at
        )::int as "alreadyConnectedAtVisit",
        count(*) filter (
          where payment_method_at is null or payment_method_at > first_visit_at
        )::int as "opportunities",
        count(*) filter (
          where payment_method_at > first_visit_at
            and payment_method_at <= first_visit_at + interval '24 hours'
        )::int as "convertedWithin24Hours",
        count(*) filter (
          where payment_method_at > first_visit_at
            and payment_method_at <= first_visit_at + interval '72 hours'
        )::int as "convertedWithin72Hours"
      from mature_cohort
    `);
      return { cohortResult, qualityResult, firstVisitBillingResult };
    });

  const rows = rowsFromExecute<FunnelRow>(cohortResult);
  const stallCount = (key: keyof ActivationFunnel["stalls"]) =>
    rows.reduce((total, row) => total + (Number(row[key]) || 0), 0);
  const rawWeeks = rows.map((row) => ({
    ...emptyWeek(String(row.weekStart)),
    jurisdictionCohort: jurisdictionCohort(row.jurisdictionCohort),
    signupArm: signupArm(row.signupArm),
    signups: Number(row.signups) || 0,
    reachedWorkspace: Number(row.reachedWorkspace) || 0,
    setupCompleted: Number(row.setupCompleted) || 0,
    activated: Number(row.activated) || 0,
    firstVisitCompleted: Number(row.firstVisitCompleted) || 0,
    paymentMethodCollected: Number(row.paymentMethodCollected) || 0,
    firstPositivePayment: Number(row.firstPositivePayment) || 0,
    currentlyActive: Number(row.currentlyActive) || 0,
  }));
  const weekly = new Map<string, ActivationFunnelWeek>();
  for (const row of rawWeeks) {
    const aggregate = weekly.get(row.weekStart) ?? emptyWeek(row.weekStart);
    for (const key of [
      "signups",
      "reachedWorkspace",
      "setupCompleted",
      "activated",
      "firstVisitCompleted",
      "paymentMethodCollected",
      "firstPositivePayment",
      "currentlyActive",
    ] as const) {
      aggregate[key] += row[key];
    }
    weekly.set(row.weekStart, aggregate);
  }
  const weeks = [...weekly.values()].sort((left, right) =>
    left.weekStart.localeCompare(right.weekStart),
  );
  const cohortWeeks = (
    ["confirmedUs", "confirmedNonUs", "unknown"] as const
  ).map(
    (cohort) =>
      [
        cohort,
        rawWeeks
          .filter((week) => week.jurisdictionCohort === cohort)
          .map(
            ({ jurisdictionCohort: _cohort, signupArm: _arm, ...week }) => week,
          ),
      ] as const,
  );
  const quality = rowsFromExecute<DataQualityRow>(qualityResult)[0];
  const firstVisitBilling = rowsFromExecute<FirstVisitBillingRow>(
    firstVisitBillingResult,
  )[0];
  const opportunities = Number(firstVisitBilling?.opportunities) || 0;
  const jurisdictionCohorts = Object.fromEntries(
    cohortWeeks.map(([cohort, rows]) => [cohort, summarizeWeeks(rows)]),
  ) as Record<ActivationFunnelJurisdictionCohort, ActivationFunnelTotals>;
  const signupArms = Object.fromEntries(
    (["preview", "control", "unassigned"] as const).map((arm) => [
      arm,
      summarizeWeeks(
        rawWeeks
          .filter((week) => week.signupArm === arm)
          .map(
            ({ jurisdictionCohort: _cohort, signupArm: _arm, ...week }) => week,
          ),
      ),
    ]),
  ) as Record<ActivationFunnelSignupArm, ActivationFunnelTotals>;

  return {
    days,
    weeks,
    totals: summarizeWeeks(weeks),
    stalls: {
      beforeWorkspaceNoCard: stallCount("beforeWorkspaceNoCard"),
      beforeWorkspaceWithCard: stallCount("beforeWorkspaceWithCard"),
      workspaceNoClient: stallCount("workspaceNoClient"),
      clientNoAppointment: stallCount("clientNoAppointment"),
      pendingActivation: stallCount("pendingActivation"),
    },
    jurisdictionCohorts,
    signupArms,
    firstVisitBillingConversion: {
      maturedFirstVisits: Number(firstVisitBilling?.maturedFirstVisits) || 0,
      alreadyConnectedAtVisit:
        Number(firstVisitBilling?.alreadyConnectedAtVisit) || 0,
      opportunities,
      convertedWithin24Hours:
        Number(firstVisitBilling?.convertedWithin24Hours) || 0,
      convertedWithin72Hours:
        Number(firstVisitBilling?.convertedWithin72Hours) || 0,
      conversionWithin24HoursRate: funnelRate(
        Number(firstVisitBilling?.convertedWithin24Hours) || 0,
        opportunities,
      ),
      conversionWithin72HoursRate: funnelRate(
        Number(firstVisitBilling?.convertedWithin72Hours) || 0,
        opportunities,
      ),
    },
    dataQuality: {
      confirmedUsSignups: jurisdictionCohorts.confirmedUs.signups,
      confirmedNonUsSignups: jurisdictionCohorts.confirmedNonUs.signups,
      unknownJurisdictionSignups: jurisdictionCohorts.unknown.signups,
      legacyBusinessStageRows: Number(quality?.legacyBusinessStageRows) || 0,
      unknownPaymentMethodPractices:
        Number(quality?.unknownPaymentMethodPractices) || 0,
      unknownPositivePaymentPractices:
        Number(quality?.unknownPositivePaymentPractices) || 0,
      missingRegistrationMilestones:
        Number(quality?.missingRegistrationMilestones) || 0,
      missingActivationMilestones:
        Number(quality?.missingActivationMilestones) || 0,
      unprojectedStripeEvidence:
        Number(quality?.unprojectedStripeEvidence) || 0,
      unmappedStripeEvidence: Number(quality?.unmappedStripeEvidence) || 0,
    },
  };
}
