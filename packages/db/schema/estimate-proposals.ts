import {
  check,
  foreignKey,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
  varchar,
  type AnyPgColumn,
} from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { practices } from "./practices";
import { invoices } from "./billing";
import { clients } from "./clients";
import { patients } from "./patients";
import { appointments } from "./scheduling";
import { users } from "./users";

export type EstimateProposalSnapshot = {
  formatVersion: 1;
  invoiceId: string;
  clientId: string;
  patientId: string | null;
  appointmentId: string | null;
  practiceName: string;
  practicePhone: string | null;
  practiceEmail: string | null;
  clientName: string;
  patientName: string | null;
  currency: string;
  country: string;
  timezone: string | null;
  validUntil: string | null;
  taxRatePercent: string | null;
  taxBasis: "configured_rate" | "stored_totals";
  subtotal: string;
  tax: string;
  total: string;
  items: Array<{
    id: string;
    description: string;
    quantity: number;
    unitPrice: string;
    total: string;
    taxable: boolean;
    itemType: "service" | "product";
    itemId: string | null;
  }>;
};

/** Financial proposals support ad-hoc lines and do not assert clinical consent. */
export const estimateProposalRevisions = pgTable(
  "estimate_proposal_revisions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    practiceId: uuid("practice_id")
      .notNull()
      .references(() => practices.id),
    invoiceId: uuid("invoice_id").notNull(),
    clientId: uuid("client_id")
      .notNull()
      .references(() => clients.id),
    patientId: uuid("patient_id").references(() => patients.id),
    appointmentId: uuid("appointment_id").references(() => appointments.id),
    version: integer("version").notNull(),
    previousRevisionId: uuid("previous_revision_id").references(
      (): AnyPgColumn => estimateProposalRevisions.id,
    ),
    operationId: uuid("operation_id").notNull(),
    snapshot: jsonb("snapshot").$type<EstimateProposalSnapshot>().notNull(),
    contentHash: varchar("content_hash", { length: 64 }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    createdBy: uuid("created_by")
      .notNull()
      .references(() => users.id),
    authorName: varchar("author_name", { length: 300 }).notNull(),
    publishedAt: timestamp("published_at", { withTimezone: true }),
    publishedBy: uuid("published_by").references(() => users.id),
  },
  (t) => ({
    invoiceFk: foreignKey({
      name: "estimate_revision_invoice_fk",
      columns: [t.practiceId, t.invoiceId],
      foreignColumns: [invoices.practiceId, invoices.id],
    }),
    clientFk: foreignKey({
      name: "estimate_revision_client_fk",
      columns: [t.practiceId, t.clientId],
      foreignColumns: [clients.practiceId, clients.id],
    }),
    patientFk: foreignKey({
      name: "estimate_revision_patient_fk",
      columns: [t.practiceId, t.patientId, t.clientId],
      foreignColumns: [patients.practiceId, patients.id, patients.clientId],
    }),
    authorFk: foreignKey({
      name: "estimate_revision_author_fk",
      columns: [t.practiceId, t.createdBy],
      foreignColumns: [users.practiceId, users.id],
    }),
    publisherFk: foreignKey({
      name: "estimate_revision_publisher_fk",
      columns: [t.practiceId, t.publishedBy],
      foreignColumns: [users.practiceId, users.id],
    }),
    identityUq: unique("estimate_revision_identity_uq").on(
      t.practiceId,
      t.invoiceId,
      t.id,
    ),
    versionUq: uniqueIndex("estimate_revision_version_uq").on(
      t.practiceId,
      t.invoiceId,
      t.version,
    ),
    operationUq: uniqueIndex("estimate_revision_operation_uq").on(
      t.practiceId,
      t.operationId,
    ),
    ownerIdx: index("estimate_revision_owner_idx").on(
      t.practiceId,
      t.clientId,
      t.publishedAt,
    ),
    shape: check(
      "estimate_revision_shape",
      sql`${t.version}>0 and ${t.contentHash} ~ '^[0-9a-f]{64}$' and ((${t.publishedAt} is null and ${t.publishedBy} is null) or (${t.publishedAt} is not null and ${t.publishedBy} is not null and ${t.publishedAt} >= ${t.createdAt}))`,
    ),
  }),
);

export const estimateProposalDecisions = pgTable(
  "estimate_proposal_decisions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    practiceId: uuid("practice_id")
      .notNull()
      .references(() => practices.id),
    invoiceId: uuid("invoice_id").notNull(),
    revisionId: uuid("revision_id").notNull(),
    contentHash: varchar("content_hash", { length: 64 }).notNull(),
    clientId: uuid("client_id")
      .notNull()
      .references(() => clients.id),
    decision: varchar("decision", { length: 16 })
      .$type<"accepted" | "declined">()
      .notNull(),
    source: varchar("source", { length: 20 })
      .$type<"owner_portal" | "staff_recorded">()
      .notNull(),
    ownerName: varchar("owner_name", { length: 600 }).notNull(),
    decidedAt: timestamp("decided_at", { withTimezone: true }).notNull(),
    recordedAt: timestamp("recorded_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    recordedBy: uuid("recorded_by").references(() => users.id),
    recorderName: varchar("recorder_name", { length: 300 }),
    channel: varchar("channel", { length: 20 }).notNull(),
    portalSessionId: uuid("portal_session_id"),
    note: text("note"),
    operationId: uuid("operation_id").notNull(),
  },
  (t) => ({
    revisionFk: foreignKey({
      name: "estimate_decision_revision_fk",
      columns: [t.practiceId, t.invoiceId, t.revisionId],
      foreignColumns: [
        estimateProposalRevisions.practiceId,
        estimateProposalRevisions.invoiceId,
        estimateProposalRevisions.id,
      ],
    }),
    clientFk: foreignKey({
      name: "estimate_decision_client_fk",
      columns: [t.practiceId, t.clientId],
      foreignColumns: [clients.practiceId, clients.id],
    }),
    recorderFk: foreignKey({
      name: "estimate_decision_recorder_fk",
      columns: [t.practiceId, t.recordedBy],
      foreignColumns: [users.practiceId, users.id],
    }),
    identityUq: unique("estimate_decision_identity_uq").on(
      t.practiceId,
      t.invoiceId,
      t.id,
    ),
    revisionUq: uniqueIndex("estimate_decision_revision_uq").on(
      t.practiceId,
      t.revisionId,
    ),
    operationUq: uniqueIndex("estimate_decision_operation_uq").on(
      t.practiceId,
      t.operationId,
    ),
    shape: check(
      "estimate_decision_shape",
      sql`${t.contentHash} ~ '^[0-9a-f]{64}$' and ${t.decision} in ('accepted','declined') and ${t.decidedAt} <= ${t.recordedAt} and ((${t.source}='owner_portal' and ${t.portalSessionId} is not null and ${t.recordedBy} is null and ${t.recorderName} is null and ${t.channel}='portal') or (${t.source}='staff_recorded' and ${t.portalSessionId} is null and ${t.recordedBy} is not null and ${t.recorderName} is not null and ${t.channel} in ('in_person','phone','email','portal')))`,
    ),
  }),
);
