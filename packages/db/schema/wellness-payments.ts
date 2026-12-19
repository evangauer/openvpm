import {
  pgTable,
  uuid,
  text,
  integer,
  timestamp,
  index,
  uniqueIndex,
  foreignKey,
  check,
} from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { practices } from "./practices";
import { clients } from "./clients";
import { wellnessEnrollments } from "./wellness";
import { invoices } from "./billing";

// Separate, revocable consent per enrollment. Existing enrollments have no row.
export const wellnessPaymentAuthorizations = pgTable(
  "wellness_payment_authorizations",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    practiceId: uuid("practice_id")
      .notNull()
      .references(() => practices.id),
    clientId: uuid("client_id")
      .notNull()
      .references(() => clients.id),
    enrollmentId: uuid("enrollment_id")
      .notNull()
      .references(() => wellnessEnrollments.id),
    accountId: text("account_id").notNull(),
    customerId: text("customer_id"),
    sessionId: text("session_id"),
    paymentMethodId: text("payment_method_id"),
    state: text("state")
      .$type<"pending" | "active" | "revoked">()
      .notNull()
      .default("pending"),
    consent: text("consent").notNull(),
    consentAmountCents: integer("consent_amount_cents").notNull(),
    currency: text("currency").notNull(),
    interval: text("interval").notNull(),
    consentedAt: timestamp("consented_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
  },
  (t) => ({
    identity: uniqueIndex("wellness_auth_identity_uq").on(
      t.practiceId,
      t.id,
      t.clientId,
      t.enrollmentId,
      t.accountId,
    ),
    enrollmentScope: foreignKey({
      name: "wellness_auth_enrollment_scope_fk",
      columns: [t.practiceId, t.enrollmentId, t.clientId],
      foreignColumns: [
        wellnessEnrollments.practiceId,
        wellnessEnrollments.id,
        wellnessEnrollments.clientId,
      ],
    }),
    clientScope: foreignKey({
      name: "wellness_auth_client_scope_fk",
      columns: [t.practiceId, t.clientId],
      foreignColumns: [clients.practiceId, clients.id],
    }),
    stateCheck: check(
      "wellness_auth_state_check",
      sql`${t.state} in ('pending', 'active', 'revoked')`,
    ),
    current: uniqueIndex("wellness_authorization_current_uq")
      .on(t.practiceId, t.enrollmentId)
      .where(sql`${t.state} <> 'revoked'`),
  }),
);

export const wellnessCollections = pgTable(
  "wellness_collections",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    practiceId: uuid("practice_id")
      .notNull()
      .references(() => practices.id),
    clientId: uuid("client_id")
      .notNull()
      .references(() => clients.id),
    enrollmentId: uuid("enrollment_id")
      .notNull()
      .references(() => wellnessEnrollments.id),
    authorizationId: uuid("authorization_id")
      .notNull()
      .references(() => wellnessPaymentAuthorizations.id),
    invoiceId: uuid("invoice_id")
      .notNull()
      .references(() => invoices.id),
    accountId: text("account_id").notNull(),
    customerId: text("customer_id").notNull(),
    paymentMethodId: text("payment_method_id").notNull(),
    applicationFeeCents: integer("application_fee_cents").notNull().default(0),
    amountCents: integer("amount_cents").notNull(),
    currency: text("currency").notNull(),
    paymentIntentId: text("payment_intent_id"),
    state: text("state")
      .$type<
        | "queued"
        | "pending"
        | "authentication_required"
        | "failed"
        | "cancel_requested"
        | "cancelled"
        | "succeeded"
        | "review_required"
      >()
      .notNull()
      .default("queued"),
    // Persisted before any provider request, never reset. Expired unknown creates
    // require human reconciliation instead of replaying a pruned Stripe key.
    startedAt: timestamp("started_at", { withTimezone: true }),
    nextAttemptAt: timestamp("next_attempt_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    authScope: foreignKey({
      name: "wellness_collection_auth_scope_fk",
      columns: [
        t.practiceId,
        t.authorizationId,
        t.clientId,
        t.enrollmentId,
        t.accountId,
      ],
      foreignColumns: [
        wellnessPaymentAuthorizations.practiceId,
        wellnessPaymentAuthorizations.id,
        wellnessPaymentAuthorizations.clientId,
        wellnessPaymentAuthorizations.enrollmentId,
        wellnessPaymentAuthorizations.accountId,
      ],
    }),
    invoiceScope: foreignKey({
      name: "wellness_collection_invoice_scope_fk",
      columns: [t.practiceId, t.invoiceId],
      foreignColumns: [invoices.practiceId, invoices.id],
    }),
    stateCheck: check(
      "wellness_collection_state_check",
      sql`${t.state} in ('queued', 'pending', 'authentication_required', 'failed', 'cancel_requested', 'cancelled', 'succeeded', 'review_required')`,
    ),
    amountCheck: check(
      "wellness_collection_amount_check",
      sql`${t.amountCents} > 0 and ${t.applicationFeeCents} >= 0 and ${t.applicationFeeCents} < ${t.amountCents}`,
    ),
    invoice: uniqueIndex("wellness_collection_invoice_uq").on(t.invoiceId),
    intent: uniqueIndex("wellness_collection_intent_uq").on(
      t.accountId,
      t.paymentIntentId,
    ),
    due: index("wellness_collection_due_idx").on(t.nextAttemptAt, t.state),
  }),
);
