import { sql } from "drizzle-orm";
import type { UsageUnit } from "@openpims/db";
import type { Database } from "@openpims/db/client";
import { rowsFromExecute } from "@/lib/db/execute-rows";
import { withSystem } from "@/lib/tenant-db";
import {
  CLOUD_LOCATION_UNIT_PRICE_ANNUAL_USD,
  CLOUD_LOCATION_UNIT_PRICE_MONTHLY_USD,
  CLOUD_USAGE_PRICING,
  USAGE_UNIT_ORDER,
} from "@/lib/billing/plans";
import { METER_SEND_MAX_AGE_MS } from "@/lib/billing/stripe-meters";

/**
 * Operator view of hosted usage billing: usage and overage by unit over a
 * window, the overage still waiting for Stripe, provider cost against
 * revenue, and the monthly versus annual split. Internal and test practices
 * marked analyticsExcluded are left out, as are deleted practices.
 */

export const USAGE_BILLING_WINDOWS = [7, 30, 90] as const;
export type UsageBillingWindow = (typeof USAGE_BILLING_WINDOWS)[number];

type Numeric = number | string | null;

export interface UnitUsageRow {
  unit: string;
  cadence: string;
  billable: Numeric;
  overage: Numeric;
  costMicros: Numeric;
  unknownCost: Numeric;
  events: Numeric;
}

export interface MeterQueueRow {
  pendingRows: Numeric;
  pendingUnits: Numeric;
  beforeAttachedRows: Numeric;
  tooOldRows: Numeric;
  heldRows: Numeric;
  noCustomerRows: Numeric;
  sentInWindow: Numeric;
}

export interface SubscriptionRow {
  cadence: string;
  trialing: boolean;
  practices: Numeric;
  locations: Numeric;
}

export interface TopPracticeRow {
  practiceId: string;
  name: string;
  cadence: string | null;
  overageCents: Numeric;
  costMicros: Numeric;
}

export interface UsageBillingReport {
  asOf: string;
  windowDays: number;
  units: Array<{
    unit: UsageUnit;
    label: string;
    billableUnits: number;
    overageUnits: number;
    overageUsd: number;
    estimatedCostUsd: number;
    eventsWithoutCost: number;
    events: number;
  }>;
  meterQueue: {
    pendingRows: number;
    pendingUnits: number;
    beforeAttachedRows: number;
    tooOldRows: number;
    heldRows: number;
    noCustomerRows: number;
    sentInWindow: number;
  };
  cadences: Array<{
    cadence: "month" | "year" | "unknown";
    payingPractices: number;
    payingLocations: number;
    trialingPractices: number;
    baseMonthlyRevenueUsd: number;
    overageUsd: number;
  }>;
  totals: {
    baseRevenueInWindowUsd: number;
    overageUsd: number;
    estimatedCostUsd: number;
    /** Provider cost as a share of revenue in the window (0–1); null without revenue. */
    costShare: number | null;
  };
  topPractices: Array<{
    practiceId: string;
    name: string;
    cadence: string | null;
    overageUsd: number;
    estimatedCostUsd: number;
  }>;
}

const num = (value: Numeric): number => {
  const parsed = typeof value === "number" ? value : Number(value ?? 0);
  return Number.isFinite(parsed) ? parsed : 0;
};

const cents = (usd: number) => Math.round(usd * 100);
const roundUsd = (value: number) => Math.round(value * 100) / 100;
const AVERAGE_MONTH_DAYS = 365.25 / 12;

function cadenceKey(value: string | null | undefined): "month" | "year" | "unknown" {
  return value === "month" || value === "year" ? value : "unknown";
}

/** Pure: turn the loader's rows into the report. */
export function buildUsageBillingReport(input: {
  asOf: Date;
  windowDays: number;
  unitRows: UnitUsageRow[];
  queue: MeterQueueRow | undefined;
  subscriptionRows: SubscriptionRow[];
  topRows: TopPracticeRow[];
}): UsageBillingReport {
  const units = USAGE_UNIT_ORDER.map((unit) => {
    const rows = input.unitRows.filter((row) => row.unit === unit);
    const overageUnits = rows.reduce((sum, row) => sum + num(row.overage), 0);
    return {
      unit,
      label: CLOUD_USAGE_PRICING[unit].label,
      billableUnits: rows.reduce((sum, row) => sum + num(row.billable), 0),
      overageUnits,
      overageUsd: roundUsd(overageUnits * CLOUD_USAGE_PRICING[unit].overagePriceUsd),
      estimatedCostUsd: roundUsd(
        rows.reduce((sum, row) => sum + num(row.costMicros), 0) / 1_000_000,
      ),
      eventsWithoutCost: rows.reduce((sum, row) => sum + num(row.unknownCost), 0),
      events: rows.reduce((sum, row) => sum + num(row.events), 0),
    };
  });

  const cadences = (["month", "year", "unknown"] as const).map((cadence) => {
    const subscriptions = input.subscriptionRows.filter(
      (row) => cadenceKey(row.cadence) === cadence,
    );
    const paying = subscriptions.filter((row) => !row.trialing);
    const payingLocations = paying.reduce((sum, row) => sum + num(row.locations), 0);
    const monthlyPerLocation =
      cadence === "year"
        ? CLOUD_LOCATION_UNIT_PRICE_ANNUAL_USD / 12
        : cadence === "month"
          ? CLOUD_LOCATION_UNIT_PRICE_MONTHLY_USD
          : 0;
    const overageUsd = input.unitRows
      .filter((row) => cadenceKey(row.cadence) === cadence)
      .reduce(
        (sum, row) =>
          sum +
          num(row.overage) *
            (CLOUD_USAGE_PRICING[row.unit as UsageUnit]?.overagePriceUsd ?? 0),
        0,
      );
    return {
      cadence,
      payingPractices: paying.reduce((sum, row) => sum + num(row.practices), 0),
      payingLocations,
      trialingPractices: subscriptions
        .filter((row) => row.trialing)
        .reduce((sum, row) => sum + num(row.practices), 0),
      baseMonthlyRevenueUsd: roundUsd(payingLocations * monthlyPerLocation),
      overageUsd: roundUsd(overageUsd),
    };
  });

  const baseMonthly = cadences.reduce((sum, row) => sum + row.baseMonthlyRevenueUsd, 0);
  const baseRevenueInWindowUsd = roundUsd(
    (baseMonthly * input.windowDays) / AVERAGE_MONTH_DAYS,
  );
  const overageUsd = roundUsd(units.reduce((sum, row) => sum + row.overageUsd, 0));
  const estimatedCostUsd = roundUsd(
    units.reduce((sum, row) => sum + row.estimatedCostUsd, 0),
  );
  const revenue = baseRevenueInWindowUsd + overageUsd;
  const queue = input.queue;

  return {
    asOf: input.asOf.toISOString(),
    windowDays: input.windowDays,
    units,
    meterQueue: {
      pendingRows: num(queue?.pendingRows ?? 0),
      pendingUnits: num(queue?.pendingUnits ?? 0),
      beforeAttachedRows: num(queue?.beforeAttachedRows ?? 0),
      tooOldRows: num(queue?.tooOldRows ?? 0),
      heldRows: num(queue?.heldRows ?? 0),
      noCustomerRows: num(queue?.noCustomerRows ?? 0),
      sentInWindow: num(queue?.sentInWindow ?? 0),
    },
    cadences,
    totals: {
      baseRevenueInWindowUsd,
      overageUsd,
      estimatedCostUsd,
      costShare: revenue > 0 ? Math.round((estimatedCostUsd / revenue) * 1000) / 1000 : null,
    },
    topPractices: input.topRows.map((row) => ({
      practiceId: row.practiceId,
      name: row.name,
      cadence: row.cadence,
      overageUsd: roundUsd(num(row.overageCents) / 100),
      estimatedCostUsd: roundUsd(num(row.costMicros) / 1_000_000),
    })),
  };
}

export async function loadUsageBillingReport(
  db: Database,
  options: { windowDays?: UsageBillingWindow; asOf?: Date } = {},
): Promise<UsageBillingReport> {
  const asOf = options.asOf ?? new Date();
  const windowDays = options.windowDays ?? 30;
  const since = new Date(asOf.getTime() - windowDays * 24 * 60 * 60 * 1000).toISOString();
  const sendCutoff = new Date(asOf.getTime() - METER_SEND_MAX_AGE_MS).toISOString();
  const priceCents = Object.fromEntries(
    USAGE_UNIT_ORDER.map((unit) => [unit, cents(CLOUD_USAGE_PRICING[unit].overagePriceUsd)]),
  ) as Record<UsageUnit, number>;
  const included = sql`p.deleted_at is null and p.settings ->> 'analyticsExcluded' is distinct from 'true'`;

  const raw = await withSystem(db, async (tx) => {
    const unitRows = rowsFromExecute<UnitUsageRow>(
      await tx.execute(sql`
        select
          u.unit as "unit",
          coalesce(p.billing_cadence, 'unknown') as "cadence",
          coalesce(sum(u.billable_quantity), 0)::bigint as "billable",
          coalesce(sum(u.overage_quantity), 0)::bigint as "overage",
          coalesce(sum(u.estimated_cost_micros), 0)::bigint as "costMicros",
          count(*) filter (where u.estimated_cost_micros is null)::int as "unknownCost",
          count(*)::int as "events"
        from usage_records u
        join practices p on p.id = u.practice_id
        where u.deleted_at is null
          and ${included}
          and u.occurred_at >= ${since}::timestamptz
        group by u.unit, coalesce(p.billing_cadence, 'unknown')
      `),
    );
    const [queue] = rowsFromExecute<MeterQueueRow>(
      await tx.execute(sql`
        with unsent as (
          select
            u.overage_quantity,
            u.occurred_at,
            p.recovery_hold,
            p.stripe_customer_id,
            p.usage_meters_attached_at
          from usage_records u
          join practices p on p.id = u.practice_id
          where u.deleted_at is null
            and u.overage_quantity > 0
            and u.stripe_metered_at is null
            and ${included}
        ),
        classified as (
          select *,
            case
              when stripe_customer_id is null then 'no_customer'
              when recovery_hold then 'held'
              when usage_meters_attached_at is null
                or occurred_at < usage_meters_attached_at then 'before_attached'
              when occurred_at < ${sendCutoff}::timestamptz then 'too_old'
              else 'pending'
            end as state
          from unsent
        )
        select
          count(*) filter (where state = 'pending')::int as "pendingRows",
          coalesce(sum(overage_quantity) filter (where state = 'pending'), 0)::bigint as "pendingUnits",
          count(*) filter (where state = 'before_attached')::int as "beforeAttachedRows",
          count(*) filter (where state = 'too_old')::int as "tooOldRows",
          count(*) filter (where state = 'held')::int as "heldRows",
          count(*) filter (where state = 'no_customer')::int as "noCustomerRows",
          (
            select count(*)::int from usage_records sent
            where sent.stripe_metered_at >= ${since}::timestamptz
          ) as "sentInWindow"
        from classified
      `),
    );
    const subscriptionRows = rowsFromExecute<SubscriptionRow>(
      await tx.execute(sql`
        select
          coalesce(p.billing_cadence, 'unknown') as "cadence",
          (p.billing_status = 'trialing') as "trialing",
          count(*)::int as "practices",
          coalesce(sum(greatest(coalesce(p.billed_location_quantity, 1), 1)), 0)::int as "locations"
        from practices p
        where ${included}
          and p.stripe_subscription_id is not null
          and p.subscription_tier <> 'free'
          and p.billing_status in ('trialing', 'active', 'past_due')
        group by 1, 2
      `),
    );
    const topRows = rowsFromExecute<TopPracticeRow>(
      await tx.execute(sql`
        select
          p.id as "practiceId",
          p.name as "name",
          p.billing_cadence as "cadence",
          coalesce(sum(
            u.overage_quantity * case u.unit
              when 'ai_action' then ${priceCents.ai_action}
              when 'scribe_minute' then ${priceCents.scribe_minute}
              when 'text_segment' then ${priceCents.text_segment}
              else 0
            end
          ), 0)::bigint as "overageCents",
          coalesce(sum(u.estimated_cost_micros), 0)::bigint as "costMicros"
        from usage_records u
        join practices p on p.id = u.practice_id
        where u.deleted_at is null
          and ${included}
          and u.occurred_at >= ${since}::timestamptz
        group by p.id, p.name, p.billing_cadence
        order by "overageCents" desc, "costMicros" desc
        limit 10
      `),
    );
    return { unitRows, queue, subscriptionRows, topRows };
  });

  return buildUsageBillingReport({ asOf, windowDays, ...raw });
}
