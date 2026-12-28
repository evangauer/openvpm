import { allottedPreviewState } from "./preview-allotments";
import { and, asc, eq, gte, isNotNull, isNull, lt, sql } from "drizzle-orm";
import { db as rootDb, type Database } from "@openpims/db/client";
import {
  practices,
  usageRecords,
  type UsageFeature,
  type UsageUnit,
} from "@openpims/db";
import { withSystem } from "@/lib/tenant-db";
import { alertOps } from "@/lib/alerts";
import type { ModelUsage } from "@/lib/ai/model-usage";
import { smsSegmentsFor } from "@/lib/sms-segments";
import {
  CLOUD_USAGE_PRICING,
  USAGE_ABUSE_ALERT_PER_LOCATION,
  USAGE_UNIT_ORDER,
  billingEnforced,
} from "./plans";
import {
  overageForEvent,
  overageUnits,
  overageUsd,
  projectedOverageUnits,
  resolveUsagePeriod,
  unitAllowance,
  usageWarningLevel,
  type PracticeUsageState,
  type UsagePeriod,
  type UsageWarningLevel,
} from "./allowance";
import {
  METER_SEND_MAX_AGE_MS,
  meterTimestampSendable,
  recordMeterEvent,
} from "./stripe-meters";
import { sendUsageWarnings, usageWarningCrossed } from "./usage-warnings";

/**
 * The hosted usage ledger. Every AI action, Scribe recording chunk and
 * outbound text is one row with an idempotent `sourceKey`. The row records how
 * much of it counts against the clinic's allowance and how much is overage;
 * only overage is reported to Stripe, always with the time it happened.
 *
 * Self-host (HOSTED_BILLING_ENABLED unset) never writes here and never calls
 * Stripe: every function returns early.
 */

export const FEATURE_UNITS: Record<UsageFeature, UsageUnit> = {
  agent: "ai_action",
  soap_draft: "ai_action",
  scribe_audio: "scribe_minute",
  sms_out: "text_segment",
};

export type PostCommitEffect = (rootDb: Database) => Promise<void>;
export type AfterCommit = (effect: PostCommitEffect) => void;

export interface UsageEventInput {
  practiceId: string;
  feature: UsageFeature;
  /** Unique per practice + feature: the same key is only ever counted once. */
  sourceKey: string;
  /** Measured amount in the feature's unit. Defaults to 1. */
  quantity?: number;
  /** Units counted against the allowance. Defaults to `quantity`. */
  billableQuantity?: number;
  occurredAt?: Date;
  /** Provider usage for cost tracking (AI features). */
  model?: ModelUsage | null;
  /** Cost estimate when there is no model (texting). */
  estimatedCostMicros?: number | null;
}

export interface RecordedUsageEvent {
  id: string;
  practiceId: string;
  unit: UsageUnit;
  period: UsagePeriod;
  usedBefore: number;
  usedAfter: number;
  /** Allowance (paid) or hard cap (trial); null = no metered usage. */
  limit: number | null;
  trial: boolean;
  locations: number;
  overageQuantity: number;
  /** False until the subscription carries the overage prices (nothing is charged). */
  overageBilled: boolean;
  /** Delivery to Stripe and ops waits while a clinic is under recovery hold. */
  recoveryHold: boolean;
}

export type MeterUsageResult = "metered" | "skipped" | "failed";

export interface UsageReconciliationResult {
  attempted: number;
  metered: number;
  skipped: number;
  /** Accepted texts whose usage row was missing and has now been written. */
  smsRecovered: number;
}

/** UTC calendar month as YYYY-MM, kept on every row for exports. */
export function currentPeriodMonth(now: Date = new Date()): string {
  return now.toISOString().slice(0, 7);
}

export function meterIdentifierForUsageRecord(usageRecordId: string): string {
  return `usage:${usageRecordId}`;
}

/** Pure: did usage cross the location-scaled abuse threshold with this event? */
export function crossesAbuseThreshold(
  unit: UsageUnit,
  locations: number,
  before: number,
  after: number,
): boolean {
  const threshold = USAGE_ABUSE_ALERT_PER_LOCATION[unit] * Math.max(1, locations);
  return before < threshold && after >= threshold;
}

const PRACTICE_USAGE_COLUMNS = {
  id: practices.id,
  tier: practices.subscriptionTier,
  billingStatus: practices.billingStatus,
  trialEndsAt: practices.trialEndsAt,
  stripeSubscriptionId: practices.stripeSubscriptionId,
  previewEndsAt: practices.previewEndsAt,
  billingCadence: practices.billingCadence,
  billingPeriodStart: practices.billingPeriodStart,
  billingPeriodEnd: practices.billingPeriodEnd,
  usagePeriodStart: practices.usagePeriodStart,
  usagePeriodEnd: practices.usagePeriodEnd,
  billedLocationQuantity: practices.billedLocationQuantity,
  recoveryHold: practices.recoveryHold,
  usageMetersAttachedAt: practices.usageMetersAttachedAt,
};

export type PracticeUsageRow = PracticeUsageState & {
  previewEndsAt: Date | null;
  stripeSubscriptionId: string | null;
  id: string;
  recoveryHold: boolean;
  /** When the subscription first carried every overage price; null = never. */
  usageMetersAttachedAt: Date | null;
};

/**
 * Overage is only billed once the clinic's subscription carries the overage
 * prices. Until then usage above the allowance is recorded but never charged,
 * so clinics must not be told it will be.
 */
export function overageBilledFor(practice: {
  usageMetersAttachedAt?: Date | null;
}): boolean {
  return Boolean(practice.usageMetersAttachedAt);
}

export async function loadPracticeUsageState(
  tx: Database,
  practiceId: string,
): Promise<PracticeUsageRow | null> {
  const [row] = await tx
    .select(PRACTICE_USAGE_COLUMNS)
    .from(practices)
    .where(and(eq(practices.id, practiceId), isNull(practices.deletedAt)))
    .limit(1);
  return row ?? null;
}

/** Billable units of `unit` already counted in `period`. */
export async function unitUsedInPeriod(
  tx: Database,
  practiceId: string,
  unit: UsageUnit,
  period: { start: Date; end: Date },
): Promise<number> {
  const [row] = await tx
    .select({
      total: sql<number>`coalesce(sum(${usageRecords.billableQuantity}), 0)::int`,
    })
    .from(usageRecords)
    .where(
      and(
        eq(usageRecords.practiceId, practiceId),
        eq(usageRecords.unit, unit),
        gte(usageRecords.occurredAt, period.start),
        lt(usageRecords.occurredAt, period.end),
        isNull(usageRecords.deletedAt),
      ),
    );
  return Number(row?.total ?? 0);
}

/**
 * Serialize allowance decisions per practice and unit for the rest of the
 * transaction, so two events at the boundary cannot both be "included".
 */
async function lockPracticeUnit(tx: Database, practiceId: string, unit: UsageUnit) {
  await tx.execute(
    sql`select pg_advisory_xact_lock(hashtextextended(${`usage:${practiceId}:${unit}`}, 0))`,
  );
}

function wholeUnits(value: number | undefined, fallback: number): number {
  if (value === undefined) return fallback;
  return Number.isFinite(value) ? Math.max(0, Math.floor(value)) : 0;
}

async function insertUsageEvent(
  tx: Database,
  input: UsageEventInput,
): Promise<RecordedUsageEvent | null> {
  const unit = FEATURE_UNITS[input.feature];
  const quantity = wholeUnits(input.quantity, 1);
  const occurredAt = input.occurredAt ?? new Date();
  const sourceKey = input.sourceKey.trim().slice(0, 200);
  if (!sourceKey) throw new Error("Usage events need a source key.");

  const practice = await loadPracticeUsageState(tx, input.practiceId);
  if (!practice) return null;

  // Keep provider cost evidence, while excluding pre-card work from the next trial or billing period.
  const billable = allottedPreviewState(practice, occurredAt)
    ? 0
    : Math.min(wholeUnits(input.billableQuantity, quantity), quantity);
  await lockPracticeUnit(tx, input.practiceId, unit);
  const period = resolveUsagePeriod(practice, occurredAt);
  const allowance = unitAllowance(unit, practice, { at: occurredAt });
  const usedBefore = await unitUsedInPeriod(tx, input.practiceId, unit, period);
  // No overage in a trial (hard caps instead) or on plans without metering.
  const overageQuantity =
    allowance && !allowance.trial
      ? overageForEvent(usedBefore, billable, allowance.limit)
      : 0;

  const model = input.model ?? null;
  const [row] = await tx
    .insert(usageRecords)
    .values({
      practiceId: input.practiceId,
      kind: unit,
      quantity,
      periodMonth: currentPeriodMonth(occurredAt),
      feature: input.feature,
      unit,
      billableQuantity: billable,
      overageQuantity,
      sourceKey,
      occurredAt,
      provider: model?.provider ?? null,
      model: model?.model ?? null,
      inputTokens: model?.inputTokens ?? null,
      cachedInputTokens: model?.cachedInputTokens ?? null,
      outputTokens: model?.outputTokens ?? null,
      thinkingTokens: model?.thinkingTokens ?? null,
      estimatedCostMicros: model
        ? model.estimatedCostMicros
        : (input.estimatedCostMicros ?? null),
    })
    .onConflictDoNothing({
      target: [usageRecords.practiceId, usageRecords.feature, usageRecords.sourceKey],
    })
    .returning({ id: usageRecords.id });
  // Already recorded under this source key: counting it again would double-bill.
  if (!row) return null;

  return {
    id: row.id,
    practiceId: input.practiceId,
    unit,
    period,
    usedBefore,
    usedAfter: usedBefore + billable,
    limit: allowance?.limit ?? null,
    trial: allowance?.trial ?? false,
    locations: allowance?.locations ?? 1,
    overageQuantity,
    overageBilled: overageBilledFor(practice),
    recoveryHold: practice.recoveryHold,
  };
}

/** Stripe delivery and the ops alert, after the usage row has committed. */
async function deliverUsageFollowUps(event: RecordedUsageEvent): Promise<void> {
  // Keep the local ledger complete while a clinic is held, but defer all
  // provider and ops delivery until recovery is explicitly released.
  if (event.recoveryHold) return;
  try {
    if (crossesAbuseThreshold(event.unit, event.locations, event.usedBefore, event.usedAfter)) {
      const threshold = USAGE_ABUSE_ALERT_PER_LOCATION[event.unit] * Math.max(1, event.locations);
      await alertOps(
        `usage spike: ${event.unit}`,
        `Practice ${event.practiceId} crossed ${threshold} ${event.unit} (${event.locations} location(s)) in the period starting ${event.period.start.toISOString()} (now ${event.usedAfter}). Overage is billed past the allowance — review for abuse.`,
      );
    }
  } catch (e) {
    console.error("[usage] spike alert failed", event.unit, e);
  }
  if (event.overageQuantity > 0) {
    await meterUsageRecord(event.id);
  }
  const level = usageWarningCrossed(event.usedBefore, event.usedAfter, event.limit);
  // A trial limit is a real stop, so it always warns. An allowance only warns
  // once passing it costs the clinic something.
  if (level && (event.trial || event.overageBilled)) {
    await sendUsageWarnings({
      practiceId: event.practiceId,
      unit: event.unit,
      level,
      used: event.usedAfter,
      limit: event.limit!,
      trial: event.trial,
      period: event.period,
    });
  }
}

/**
 * Record one usage event. Hosted only: on self-host this returns null without
 * touching the database or Stripe.
 *
 * With `tx`, the row is written in the caller's transaction (so it commits or
 * rolls back with the work it measures) and errors propagate: usage is never
 * silently dropped. Stripe delivery then runs through `afterCommit` when the
 * caller has one, otherwise the hourly reconciliation sends it.
 * With `tx = null` the event gets its own transaction and is delivered right
 * after it commits.
 *
 * Returns null when billing is off, the practice is gone, or the source key
 * was already recorded (an idempotent replay).
 */
export async function recordUsageEvent(
  tx: Database | null,
  input: UsageEventInput,
  options: { afterCommit?: AfterCommit } = {},
): Promise<RecordedUsageEvent | null> {
  if (!billingEnforced()) return null;
  if (tx) {
    const recorded = await insertUsageEvent(tx, input);
    if (recorded && options.afterCommit) {
      options.afterCommit(() => deliverUsageFollowUps(recorded));
    }
    return recorded;
  }
  const recorded = await withSystem(rootDb, (systemTx) =>
    insertUsageEvent(systemTx, input),
  );
  if (recorded) await deliverUsageFollowUps(recorded);
  return recorded;
}

export type MeterEligibility =
  | "send"
  | "already_sent"
  | "no_overage"
  | "no_customer"
  | "held"
  | "meters_not_attached"
  | "before_meters_attached"
  | "too_old";

/**
 * Pure: may this usage row's overage be reported to Stripe now? Overage that
 * happened before the subscription carried the overage prices, or longer ago
 * than Stripe accepts, stays local and shows up in the operator view.
 */
export function meterEligibility(
  row: {
    overageQuantity: number;
    stripeMeteredAt: Date | null;
    occurredAt: Date;
    stripeCustomerId: string | null;
    recoveryHold: boolean;
    usageMetersAttachedAt: Date | null;
  },
  now: Date = new Date(),
): MeterEligibility {
  if (row.stripeMeteredAt) return "already_sent";
  if (row.overageQuantity <= 0) return "no_overage";
  if (!row.stripeCustomerId) return "no_customer";
  if (row.recoveryHold) return "held";
  if (!row.usageMetersAttachedAt) return "meters_not_attached";
  if (row.occurredAt.getTime() < row.usageMetersAttachedAt.getTime()) {
    return "before_meters_attached";
  }
  if (!meterTimestampSendable(row.occurredAt, now)) return "too_old";
  return "send";
}

/**
 * Report one row's overage to Stripe and mark it sent. Locks the row so the
 * post-commit delivery and the reconciliation job never both send it.
 */
export async function meterUsageRecord(usageRecordId: string): Promise<MeterUsageResult> {
  if (!billingEnforced()) return "skipped";
  try {
    return await withSystem(rootDb, async (tx) => {
      const [row] = await tx
        .select({
          id: usageRecords.id,
          unit: usageRecords.unit,
          overageQuantity: usageRecords.overageQuantity,
          occurredAt: usageRecords.occurredAt,
          stripeMeteredAt: usageRecords.stripeMeteredAt,
          stripeCustomerId: practices.stripeCustomerId,
          stripeBillingAccount: practices.stripeBillingAccount,
          recoveryHold: practices.recoveryHold,
          usageMetersAttachedAt: practices.usageMetersAttachedAt,
        })
        .from(usageRecords)
        .innerJoin(practices, eq(practices.id, usageRecords.practiceId))
        .where(
          and(
            eq(usageRecords.id, usageRecordId),
            isNull(usageRecords.deletedAt),
            isNull(practices.deletedAt),
          ),
        )
        .limit(1)
        .for("update", { of: usageRecords, skipLocked: true });
      if (!row || meterEligibility(row) !== "send") return "skipped";

      const identifier = meterIdentifierForUsageRecord(row.id);
      const metered = await recordMeterEvent({
        unit: row.unit as UsageUnit,
        stripeCustomerId: row.stripeCustomerId!,
        billingAccount: row.stripeBillingAccount,
        value: row.overageQuantity,
        identifier,
        occurredAt: row.occurredAt,
      });
      if (!metered) return "failed";
      await tx
        .update(usageRecords)
        .set({ stripeMeterIdentifier: identifier, stripeMeteredAt: new Date() })
        .where(and(eq(usageRecords.id, row.id), isNull(usageRecords.deletedAt)));
      return "metered";
    });
  } catch (e) {
    console.error("[usage] meter event failed", usageRecordId, e);
    return "failed";
  }
}

/**
 * Write the usage row for any accepted text that is missing one (for example
 * when the process stopped between delivery and metering). Only covers texts
 * sent since this ledger began keying texts by attempt, so texts counted by
 * the earlier per-message ledger are never counted twice.
 */
export async function recordMissingSmsUsage(opts: { limit?: number } = {}): Promise<number> {
  if (!billingEnforced()) return 0;
  const limit = Math.min(Math.max(opts.limit ?? 100, 1), 500);
  // The database driver rejects a Date placed directly in a sql template.
  const cutoff = new Date(Date.now() - METER_SEND_MAX_AGE_MS).toISOString();
  const settled = new Date(Date.now() - 10 * 60 * 1000).toISOString();
  const rows = await withSystem(rootDb, async (tx) => {
    const result = await tx.execute<{
      attemptId: string;
      practiceId: string;
      body: string;
      acceptedAt: Date | string;
    }>(sql`
      select a.id as "attemptId", a.practice_id as "practiceId", a.body as "body",
        accepted.created_at as "acceptedAt"
      from sms_send_attempts a
      join practices p on p.id = a.practice_id and p.deleted_at is null
      join lateral (
        select ev.outcome, ev.created_at
        from sms_send_attempt_events ev
        where ev.practice_id = a.practice_id and ev.attempt_id = a.id
        order by (ev.kind = 'reconciliation') desc, ev.created_at desc, ev.id desc
        limit 1
      ) accepted on true
      where a.provider <> 'console'
        and accepted.outcome = 'accepted'
        and accepted.created_at >= ${cutoff}::timestamptz
        and accepted.created_at < ${settled}::timestamptz
        and a.created_at >= (
          select min(ledger.occurred_at) from usage_records ledger
          where ledger.feature = 'sms_out' and ledger.source_key like 'sms:%'
        )
        and not exists (
          select 1 from usage_records u
          where u.practice_id = a.practice_id
            and u.feature = 'sms_out'
            and u.source_key = 'sms:' || a.id::text
        )
      order by accepted.created_at
      limit ${limit}
    `);
    return Array.from(result);
  });

  let recovered = 0;
  for (const row of rows) {
    try {
      const recorded = await recordSmsUsage(null, {
        practiceId: row.practiceId,
        attemptId: row.attemptId,
        body: row.body,
        occurredAt: new Date(row.acceptedAt),
      });
      if (recorded) recovered++;
    } catch (e) {
      console.error("[usage] could not recover SMS usage", row.attemptId, e);
    }
  }
  return recovered;
}

/** Outbound text usage: segments of the final body, keyed by send attempt. */
export async function recordSmsUsage(
  tx: Database | null,
  input: { practiceId: string; attemptId: string; body: string; occurredAt?: Date },
  options: { afterCommit?: AfterCommit } = {},
): Promise<RecordedUsageEvent | null> {
  const segments = smsSegmentsFor(input.body);
  return recordUsageEvent(
    tx,
    {
      practiceId: input.practiceId,
      feature: "sms_out",
      sourceKey: `sms:${input.attemptId}`,
      quantity: segments,
      occurredAt: input.occurredAt,
      estimatedCostMicros: Math.round(
        segments * CLOUD_USAGE_PRICING.text_segment.estimatedCostUsd * 1_000_000,
      ),
    },
    options,
  );
}

/**
 * Hourly: recover missing text usage, then send every queued overage row that
 * Stripe can still accept. Idempotent: a row is marked once Stripe accepts it,
 * and each event carries a stable identifier.
 */
export async function reconcileUnmeteredUsage(
  opts: { limit?: number } = {},
): Promise<UsageReconciliationResult> {
  if (!billingEnforced()) {
    return { attempted: 0, metered: 0, skipped: 0, smsRecovered: 0 };
  }
  const limit = Math.min(Math.max(opts.limit ?? 100, 1), 500);
  const smsRecovered = await recordMissingSmsUsage({ limit });
  const cutoff = new Date(Date.now() - METER_SEND_MAX_AGE_MS);
  const rows = await withSystem(rootDb, (tx) =>
    tx
      .select({ id: usageRecords.id })
      .from(usageRecords)
      .innerJoin(
        practices,
        and(
          eq(practices.id, usageRecords.practiceId),
          isNull(practices.deletedAt),
          eq(practices.recoveryHold, false),
          isNotNull(practices.stripeCustomerId),
          isNotNull(practices.usageMetersAttachedAt),
        ),
      )
      .where(
        and(
          sql`${usageRecords.overageQuantity} > 0`,
          isNull(usageRecords.stripeMeteredAt),
          isNull(usageRecords.deletedAt),
          gte(usageRecords.occurredAt, cutoff),
          sql`${usageRecords.occurredAt} >= ${practices.usageMetersAttachedAt}`,
        ),
      )
      .orderBy(asc(usageRecords.occurredAt))
      .limit(limit),
  );

  let metered = 0;
  let skipped = 0;
  for (const row of rows) {
    const result = await meterUsageRecord(row.id);
    if (result === "metered") metered++;
    if (result === "skipped") skipped++;
  }
  return { attempted: rows.length, metered, skipped, smsRecovered };
}

export interface UnitUsageSummary {
  unit: UsageUnit;
  label: string;
  used: number;
  /** Allowance (paid) or hard cap (trial); null = no metered usage. */
  limit: number | null;
  trial: boolean;
  perLocation: number;
  locations: number;
  overagePriceUsd: number;
  overageUnits: number;
  overageUsd: number;
  projectedOverageUnits: number;
  projectedOverageUsd: number;
  warning: UsageWarningLevel;
}

export interface PracticeUsageSummary {
  period: UsagePeriod;
  trial: boolean;
  /**
   * False while the subscription does not carry the overage prices: usage
   * above the allowance is not charged, so units report no overage, no
   * projection and no warning.
   */
  overageBilled: boolean;
  units: UnitUsageSummary[];
}

/** Usage of every unit in the practice's current usage period. */
export async function practiceUsageSummary(
  tx: Database,
  practiceId: string,
  options: { now?: Date; fallbackLocationCount?: number } = {},
): Promise<PracticeUsageSummary | null> {
  const now = options.now ?? new Date();
  const practice = await loadPracticeUsageState(tx, practiceId);
  if (!practice) return null;
  const period = resolveUsagePeriod(practice, now);
  const rows = await tx
    .select({
      unit: usageRecords.unit,
      total: sql<number>`coalesce(sum(${usageRecords.billableQuantity}), 0)::int`,
    })
    .from(usageRecords)
    .where(
      and(
        eq(usageRecords.practiceId, practiceId),
        gte(usageRecords.occurredAt, period.start),
        lt(usageRecords.occurredAt, period.end),
        isNull(usageRecords.deletedAt),
      ),
    )
    .groupBy(usageRecords.unit);
  const usedByUnit = new Map(rows.map((row) => [row.unit, Number(row.total ?? 0)]));
  const overageBilled = overageBilledFor(practice);

  let trial = false;
  const units = USAGE_UNIT_ORDER.map((unit): UnitUsageSummary => {
    const used = usedByUnit.get(unit) ?? 0;
    const allowance = unitAllowance(unit, practice, {
      at: now,
      fallbackLocationCount: options.fallbackLocationCount,
    });
    trial ||= allowance?.trial ?? false;
    const limit = allowance?.limit ?? null;
    const isTrial = allowance?.trial ?? false;
    const billsOverage = allowance !== null && !isTrial && overageBilled;
    const accrued = billsOverage ? overageUnits(used, limit!) : 0;
    const projected = billsOverage
      ? projectedOverageUnits(used, limit!, period, now)
      : 0;
    return {
      unit,
      label: CLOUD_USAGE_PRICING[unit].label,
      used,
      limit,
      trial: allowance?.trial ?? false,
      perLocation: allowance?.perLocation ?? 0,
      locations: allowance?.locations ?? 1,
      overagePriceUsd: allowance?.overagePriceUsd ?? 0,
      overageUnits: accrued,
      overageUsd: overageUsd(unit, accrued),
      projectedOverageUnits: projected,
      projectedOverageUsd: overageUsd(unit, projected),
      warning:
        limit === null || !(isTrial || overageBilled)
          ? 0
          : usageWarningLevel(used, limit),
    };
  });
  return { period, trial, overageBilled, units };
}
