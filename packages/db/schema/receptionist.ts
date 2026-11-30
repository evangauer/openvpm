import { sql } from "drizzle-orm";
import { boolean, check, foreignKey, index, integer, jsonb, pgTable, text, timestamp, uniqueIndex, uuid, varchar } from "drizzle-orm/pg-core";
import { baseColumns } from "./common";
import { locations, practices } from "./practices";
import { users } from "./users";

export const receptionistConfigs = pgTable("receptionist_configs", {
  ...baseColumns(),
  practiceId: uuid("practice_id").notNull().references(() => practices.id),
  locationId: uuid("location_id").notNull(),
  enabled: boolean("enabled").notNull().default(false),
  greeting: text("greeting").notNull(),
  instructions: text("instructions").notNull().default(""),
  hours: text("hours").notNull().default(""),
  faqs: jsonb("faqs").notNull().default([]).$type<Array<{ question: string; answer: string }>>(),
  emergencyInstructions: text("emergency_instructions").notNull().default(""),
  transferNumber: varchar("transfer_number", { length: 16 }),
  voice: varchar("voice", { length: 16 }).notNull().default("Ara"),
  maxCallSeconds: integer("max_call_seconds").notNull().default(300),
  maxConcurrentCalls: integer("max_concurrent_calls").notNull().default(1),
  draftRevision: integer("draft_revision").notNull().default(1),
  publishedRevision: integer("published_revision"),
  publishedPhoneNumbers: jsonb("published_phone_numbers").notNull().default([]).$type<string[]>(),
  publishedConfig: jsonb("published_config").$type<Record<string, unknown>>(),
  publishedAt: timestamp("published_at", { withTimezone: true }),
  publishedBy: uuid("published_by"),
  testCallerNumber: varchar("test_caller_number", { length: 16 }),
  testExpiresAt: timestamp("test_expires_at", { withTimezone: true }),
  testRevision: integer("test_revision"),
  approvedCallId: uuid("approved_call_id"),
  approvedRevision: integer("approved_revision"),
  approvedAt: timestamp("approved_at", { withTimezone: true }),
  approvedBy: uuid("approved_by"),
}, (t) => ({
  locationUq: uniqueIndex("receptionist_configs_location_uq").on(t.practiceId, t.locationId),
  tenantUq: uniqueIndex("receptionist_configs_tenant_uq").on(t.practiceId, t.locationId, t.id),
  locationFk: foreignKey({ name: "receptionist_configs_location_tenant_fk", columns: [t.practiceId, t.locationId], foreignColumns: [locations.practiceId, locations.id] }),
  bounds: check("receptionist_configs_bounds", sql`${t.maxCallSeconds} between 60 and 900 and ${t.maxConcurrentCalls} between 1 and 5 and length(${t.greeting}) between 1 and 1000 and length(${t.instructions}) <= 12000 and length(${t.hours}) <= 2000`),
  voiceCheck: check("receptionist_configs_voice_check", sql`${t.voice} in ('Ara','Rex','Sal','Eve','Leo')`),
  phoneCheck: check("receptionist_configs_transfer_phone_check", sql`${t.transferNumber} is null or ${t.transferNumber} ~ '^[+][1-9][0-9]{7,14}$'`),
  revisionCheck: check("receptionist_configs_revision_check", sql`${t.draftRevision} > 0 and (${t.publishedRevision} is null or ${t.publishedRevision} > 0) and (${t.approvedRevision} is null or ${t.approvedRevision} > 0)`),
  publishedByFk: foreignKey({ name: "receptionist_configs_publisher_tenant_fk", columns: [t.practiceId, t.publishedBy], foreignColumns: [users.practiceId, users.id] }),
  approvedByFk: foreignKey({ name: "receptionist_configs_approver_tenant_fk", columns: [t.practiceId, t.approvedBy], foreignColumns: [users.practiceId, users.id] }),
}));

/** Call admission and its allowance reservation are committed together. No provider keys are stored. */
export const receptionistCalls = pgTable("receptionist_calls", {
  ...baseColumns(),
  practiceId: uuid("practice_id").notNull().references(() => practices.id),
  locationId: uuid("location_id").notNull(),
  configId: uuid("config_id").notNull(),
  provider: varchar("provider", { length: 16 }).notNull().default("grok"),
  providerCallId: varchar("provider_call_id", { length: 200 }).notNull(),
  webhookEventId: varchar("webhook_event_id", { length: 200 }).notNull(),
  callerNumber: varchar("caller_number", { length: 16 }),
  calledNumber: varchar("called_number", { length: 16 }).notNull(),
  status: varchar("status", { length: 16 }).notNull().default("active"),
  terminalReason: varchar("terminal_reason", { length: 32 }),
  startedAt: timestamp("started_at", { withTimezone: true }).notNull().defaultNow(),
  endedAt: timestamp("ended_at", { withTimezone: true }),
  durationSeconds: integer("duration_seconds"),
  usageVerified: boolean("usage_verified").notNull().default(false),
  /** Charged against a configured seconds cap, not a monetary or Stripe charge. */
  budgetSeconds: integer("budget_seconds").notNull().default(0),
  reservedSeconds: integer("reserved_seconds").notNull(),
  periodMonth: varchar("period_month", { length: 7 }).notNull(),
  workerId: varchar("worker_id", { length: 100 }).notNull(),
  leaseHash: varchar("lease_hash", { length: 64 }).notNull(),
  leaseExpiresAt: timestamp("lease_expires_at", { withTimezone: true }).notNull(),
  eventCount: integer("event_count").notNull().default(0),
  handledAt: timestamp("handled_at", { withTimezone: true }),
  handledBy: uuid("handled_by"),
  mode: varchar("mode", { length: 8 }).notNull().default("live"),
  configRevision: integer("config_revision").notNull().default(1),
  configSnapshot: jsonb("config_snapshot").$type<Record<string, unknown>>(),
  followupStatus: varchar("followup_status", { length: 16 }).notNull().default("open"),
  assigneeId: uuid("assignee_id"),
}, (t) => ({
  providerCallUq: uniqueIndex("receptionist_calls_provider_call_uq").on(t.provider, t.providerCallId),
  providerEventUq: uniqueIndex("receptionist_calls_webhook_event_uq").on(t.provider, t.webhookEventId),
  tenantUq: uniqueIndex("receptionist_calls_tenant_uq").on(t.practiceId, t.id),
  practiceStartedIdx: index("receptionist_calls_practice_started_idx").on(t.practiceId, t.startedAt),
  budgetIdx: index("receptionist_calls_budget_idx").on(t.practiceId, t.periodMonth, t.status),
  recoveryIdx: index("receptionist_calls_recovery_idx").on(t.status, t.leaseExpiresAt),
  configFk: foreignKey({ name: "receptionist_calls_config_tenant_fk", columns: [t.practiceId, t.locationId, t.configId], foreignColumns: [receptionistConfigs.practiceId, receptionistConfigs.locationId, receptionistConfigs.id] }),
  statusCheck: check("receptionist_calls_status_check", sql`${t.status} in ('active','recovering','ended')`),
  bounds: check("receptionist_calls_bounds", sql`${t.reservedSeconds} between 60 and 900 and ${t.budgetSeconds} >= 0 and (${t.durationSeconds} is null or ${t.durationSeconds} >= 0) and ${t.eventCount} between 0 and 1000`),
  lifecycle: check("receptionist_calls_lifecycle_check", sql`(${t.status} = 'ended' and ${t.endedAt} is not null and ${t.terminalReason} is not null) or (${t.status} <> 'ended' and ${t.endedAt} is null and ${t.terminalReason} is null)`),
  providerCheck: check("receptionist_calls_provider_check", sql`${t.provider} = 'grok'`),
  modeCheck: check("receptionist_calls_mode_check", sql`${t.mode} in ('live','test') and ${t.configRevision} > 0`),
  followupCheck: check("receptionist_calls_followup_check", sql`${t.followupStatus} in ('open','in_progress','done')`),
  assigneeFk: foreignKey({ name: "receptionist_calls_assignee_tenant_fk", columns: [t.practiceId, t.assigneeId], foreignColumns: [users.practiceId, users.id] }),
  handledByFk: foreignKey({ name: "receptionist_calls_handler_tenant_fk", columns: [t.practiceId, t.handledBy], foreignColumns: [users.practiceId, users.id] }),
}));

/** Staff-only follow-up history; never included in a provider prompt. */
export const receptionistActivity = pgTable("receptionist_activity", {
  ...baseColumns(),
  practiceId: uuid("practice_id").notNull().references(() => practices.id),
  callId: uuid("call_id").notNull(),
  actorId: uuid("actor_id").notNull(),
  action: varchar("action", { length: 16 }).notNull(),
  body: text("body").notNull(),
}, (t) => ({
  callFk: foreignKey({ name: "receptionist_activity_call_tenant_fk", columns: [t.practiceId, t.callId], foreignColumns: [receptionistCalls.practiceId, receptionistCalls.id] }),
  actorFk: foreignKey({ name: "receptionist_activity_actor_tenant_fk", columns: [t.practiceId, t.actorId], foreignColumns: [users.practiceId, users.id] }),
  callIdx: index("receptionist_activity_call_idx").on(t.practiceId, t.callId, t.createdAt),
  contentCheck: check("receptionist_activity_content_check", sql`${t.action} in ('note','assignment','status') and length(${t.body}) between 1 and 4000`),
}));

/** Runtime heartbeat evidence scoped only through server-owned phone bindings. */
export const receptionistServiceStatus = pgTable("receptionist_service_status", {
  ...baseColumns(),
  practiceId: uuid("practice_id").notNull().references(() => practices.id),
  locationId: uuid("location_id").notNull(),
  phoneNumber: varchar("phone_number", { length: 16 }).notNull(),
  workerId: varchar("worker_id", { length: 100 }).notNull(),
  storageReady: boolean("storage_ready").notNull(),
  version: varchar("version", { length: 40 }).notNull(),
  lastSeenAt: timestamp("last_seen_at", { withTimezone: true }).notNull(),
}, (t) => ({
  lineWorkerUq: uniqueIndex("receptionist_service_line_worker_uq").on(t.phoneNumber, t.workerId),
  locationFk: foreignKey({ name: "receptionist_service_location_tenant_fk", columns: [t.practiceId, t.locationId], foreignColumns: [locations.practiceId, locations.id] }),
  locationIdx: index("receptionist_service_location_idx").on(t.practiceId, t.locationId, t.lastSeenAt),
}));

/** Immutable provider/tool evidence. Retries use a stable event id per call. */
export const receptionistEvents = pgTable("receptionist_events", {
  ...baseColumns(),
  practiceId: uuid("practice_id").notNull().references(() => practices.id),
  callId: uuid("call_id").notNull(),
  eventId: varchar("event_id", { length: 200 }).notNull(),
  sequence: integer("sequence").notNull(),
  type: varchar("type", { length: 32 }).notNull(),
  payload: jsonb("payload").notNull().$type<Record<string, unknown>>(),
}, (t) => ({
  eventUq: uniqueIndex("receptionist_events_call_event_uq").on(t.callId, t.eventId),
  sequenceUq: uniqueIndex("receptionist_events_sequence_uq").on(t.callId, t.sequence),
  callIdx: index("receptionist_events_call_idx").on(t.practiceId, t.callId, t.createdAt),
  callFk: foreignKey({ name: "receptionist_events_call_tenant_fk", columns: [t.practiceId, t.callId], foreignColumns: [receptionistCalls.practiceId, receptionistCalls.id] }),
  typeCheck: check("receptionist_events_type_check", sql`${t.type} in ('transcript','message','appointment_request','transfer','usage','reconciliation')`),
}));
