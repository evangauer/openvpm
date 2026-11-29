import {
  check,
  pgTable,
  pgEnum,
  uuid,
  varchar,
  integer,
  timestamp,
  index,
  primaryKey,
  uniqueIndex,
} from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { baseColumns } from "./common";
import { practices } from "./practices";

/** What used the allowance. Each feature counts toward exactly one unit. */
export const USAGE_FEATURES = [
  "agent",
  "soap_draft",
  "scribe_audio",
  "sms_out",
] as const;
export type UsageFeature = (typeof USAGE_FEATURES)[number];

/** The billing meters: what a plan includes and what overage is charged in. */
export const USAGE_UNITS = ["ai_action", "scribe_minute", "text_segment"] as const;
export type UsageUnit = (typeof USAGE_UNITS)[number];

/**
 * Metered usage events for the hosted service: AI actions, Scribe minutes and
 * outbound text segments. Summed per subscription billing period against the
 * plan's included allowance; only the part of an event above the allowance
 * (`overageQuantity`) is reported to Stripe.
 * Practice-scoped → covered by RLS (see packages/db/rls/enable-rls.sql).
 * Only written when HOSTED_BILLING_ENABLED — self-host never meters.
 */
export const usageRecords = pgTable(
  "usage_records",
  {
    ...baseColumns(),
    practiceId: uuid("practice_id")
      .notNull()
      .references(() => practices.id),
    /** Legacy rows: "sms" | "ai_run". New rows repeat the unit. */
    kind: varchar("kind", { length: 16 }).notNull(),
    /** Measured amount in `unit` (e.g. minutes, segments, actions). */
    quantity: integer("quantity").notNull().default(1),
    /** UTC calendar month of the event, kept for exports and old reports. */
    periodMonth: varchar("period_month", { length: 7 }).notNull(),
    /** Stable Stripe meter-event identifier, derived from this row id. */
    stripeMeterIdentifier: varchar("stripe_meter_identifier", { length: 128 }),
    /** Set after the matching Stripe meter event is accepted. */
    stripeMeteredAt: timestamp("stripe_metered_at", { withTimezone: true }),
    feature: varchar("feature", { length: 24 }).notNull(),
    unit: varchar("unit", { length: 24 }).notNull(),
    /** Units counted against the allowance (0 for included work). */
    billableQuantity: integer("billable_quantity").notNull().default(0),
    /** Units of this event above the allowance; the only part sent to Stripe. */
    overageQuantity: integer("overage_quantity").notNull().default(0),
    /** Idempotency key: one event per practice + feature + source. */
    sourceKey: varchar("source_key", { length: 200 }).notNull(),
    occurredAt: timestamp("occurred_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    provider: varchar("provider", { length: 32 }),
    model: varchar("model", { length: 100 }),
    inputTokens: integer("input_tokens"),
    cachedInputTokens: integer("cached_input_tokens"),
    outputTokens: integer("output_tokens"),
    thinkingTokens: integer("thinking_tokens"),
    /** Internal provider cost estimate in millionths of a US dollar. */
    estimatedCostMicros: integer("estimated_cost_micros"),
  },
  (t) => ({
    practicePeriodIdx: index("usage_practice_period_idx").on(
      t.practiceId,
      t.periodMonth
    ),
    meterRetryIdx: index("usage_meter_retry_idx").on(t.stripeMeteredAt),
    sourceUq: uniqueIndex("usage_records_source_uq").on(
      t.practiceId,
      t.feature,
      t.sourceKey
    ),
    unitOccurredIdx: index("usage_records_unit_occurred_idx").on(
      t.practiceId,
      t.unit,
      t.occurredAt
    ),
    pendingOverageIdx: index("usage_records_pending_overage_idx")
      .on(t.occurredAt)
      .where(
        sql`${t.overageQuantity} > 0 and ${t.stripeMeteredAt} is null and ${t.deletedAt} is null`
      ),
    featureCheck: check(
      "usage_records_feature_check",
      sql`${t.feature} in ('agent', 'soap_draft', 'scribe_audio', 'sms_out')`
    ),
    unitCheck: check(
      "usage_records_unit_check",
      sql`${t.unit} in ('ai_action', 'scribe_minute', 'text_segment')`
    ),
    quantitiesCheck: check(
      "usage_records_quantities_check",
      sql`${t.quantity} >= 0 and ${t.billableQuantity} >= 0 and ${t.overageQuantity} >= 0 and ${t.overageQuantity} <= ${t.billableQuantity}`
    ),
    sourceKeyCheck: check(
      "usage_records_source_key_check",
      sql`length(btrim(${t.sourceKey})) > 0`
    ),
  })
);

export const stripeConversionEvidenceKindEnum = pgEnum(
  "stripe_conversion_evidence_kind",
  [
    "subscription_checkout_completed",
    "positive_subscription_invoice_paid",
  ],
);

/**
 * Durable de-dup ledger for Stripe webhooks. Cross-tenant/system table: webhook
 * handlers insert an event id + endpoint inside the same transaction as side
 * effects; a duplicate pair means that endpoint already processed the event.
 */
export const stripeEvents = pgTable(
  "stripe_events",
  {
    eventId: varchar("event_id", { length: 128 }).notNull(),
    endpoint: varchar("endpoint", { length: 64 }).notNull(),
    eventType: varchar("event_type", { length: 128 }).notNull(),
    /** Stripe's signed event.created timestamp. Null only on legacy claims. */
    eventCreatedAt: timestamp("event_created_at", { withTimezone: true }),
    /** Resolved active practice. Null means the evidence could not be mapped. */
    practiceId: uuid("practice_id").references(() => practices.id),
    /** Allowlisted Checkout Session / Invoice object id; never the raw payload. */
    objectId: varchar("object_id", { length: 128 }),
    evidenceKind: stripeConversionEvidenceKindEnum("evidence_kind"),
    /** Positive subscription invoice amount in integer minor currency units. */
    amountCents: integer("amount_cents"),
    /** Lower-case ISO 4217 code, only for positive invoice evidence. */
    currency: varchar("currency", { length: 3 }),
    processedAt: timestamp("processed_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => ({
    // checkout.session.completed is intentionally delivered to both the
    // subscription and client-invoice endpoints. Each endpoint must claim it
    // independently; redelivery to the same endpoint remains idempotent.
    pk: primaryKey({ columns: [table.eventId, table.endpoint] }),
    conversionEvidenceIdx: index("stripe_events_conversion_evidence_idx")
      .on(
        table.evidenceKind,
        table.practiceId,
        table.eventCreatedAt,
        table.eventId,
      )
      .where(sql`${table.evidenceKind} is not null`),
    evidenceShapeCheck: check(
      "stripe_events_conversion_evidence_shape_check",
      sql`(
        ${table.evidenceKind} is null and
        ${table.eventCreatedAt} is null and
        ${table.objectId} is null and
        ${table.amountCents} is null and
        ${table.currency} is null
      ) or (
        ${table.evidenceKind} is not null and
        ${table.eventCreatedAt} is not null and
        ${table.objectId} is not null and
        length(btrim(${table.objectId})) > 0 and
        (
          (${table.evidenceKind} = 'subscription_checkout_completed' and
            ${table.amountCents} is null and ${table.currency} is null) or
          (${table.evidenceKind} = 'positive_subscription_invoice_paid' and
            ${table.amountCents} is not null and ${table.amountCents} > 0 and
            ${table.currency} is not null and
            ${table.currency} ~ '^[a-z]{3}$')
        )
      )`,
    ),
  })
);

/**
 * Durable fixed-window rate-limit buckets. Global/system state because many
 * protected surfaces are pre-auth or cross-tenant (login, registration, API key
 * auth, portal booking).
 */
export const rateLimitBuckets = pgTable(
  "rate_limit_buckets",
  {
    key: varchar("key", { length: 255 }).primaryKey(),
    count: integer("count").notNull().default(0),
    resetAt: timestamp("reset_at", { withTimezone: true }).notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (table) => ({
    resetAtIdx: index("rate_limit_buckets_reset_at_idx").on(table.resetAt),
  })
);
