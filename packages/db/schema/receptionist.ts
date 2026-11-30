import { sql } from "drizzle-orm";
import { boolean, check, foreignKey, index, integer, jsonb, pgTable, text, timestamp, uniqueIndex, uuid, varchar } from "drizzle-orm/pg-core";
import { baseColumns } from "./common";
import { locations, practices } from "./practices";

export const receptionistConfigs = pgTable("receptionist_configs", {
  ...baseColumns(),
  practiceId: uuid("practice_id").notNull().references(() => practices.id),
  locationId: uuid("location_id").notNull(),
  enabled: boolean("enabled").notNull().default(false),
  greeting: text("greeting").notNull(),
  instructions: text("instructions").notNull().default(""),
  hours: text("hours").notNull().default(""),
  transferNumber: varchar("transfer_number", { length: 16 }),
  voice: varchar("voice", { length: 16 }).notNull().default("Ara"),
  maxCallSeconds: integer("max_call_seconds").notNull().default(300),
  maxConcurrentCalls: integer("max_concurrent_calls").notNull().default(1),
}, (t) => ({
  locationUq: uniqueIndex("receptionist_configs_location_uq").on(t.practiceId, t.locationId),
  tenantUq: uniqueIndex("receptionist_configs_tenant_uq").on(t.practiceId, t.locationId, t.id),
  locationFk: foreignKey({ name: "receptionist_configs_location_tenant_fk", columns: [t.practiceId, t.locationId], foreignColumns: [locations.practiceId, locations.id] }),
  bounds: check("receptionist_configs_bounds", sql`${t.maxCallSeconds} between 60 and 900 and ${t.maxConcurrentCalls} between 1 and 5 and length(${t.greeting}) between 1 and 1000 and length(${t.instructions}) <= 12000 and length(${t.hours}) <= 2000`),
  voiceCheck: check("receptionist_configs_voice_check", sql`${t.voice} in ('Ara','Rex','Sal','Eve','Leo')`),
  phoneCheck: check("receptionist_configs_transfer_phone_check", sql`${t.transferNumber} is null or ${t.transferNumber} ~ '^[+][1-9][0-9]{7,14}$'`),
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
  typeCheck: check("receptionist_events_type_check", sql`${t.type} in ('transcript','message','appointment_request','transfer','usage')`),
}));
