import { sql } from "drizzle-orm";
import {
  boolean,
  check,
  index,
  integer,
  jsonb,
  pgTable,
  timestamp,
  uniqueIndex,
  uuid,
  varchar,
} from "drizzle-orm/pg-core";
import { baseColumns } from "./common";

/**
 * This installation's own anonymous usage-statistics state. One row at most
 * (enforced by the `singleton` unique index). Sharing is off until an
 * administrator turns it on; the instance id is random and generated locally.
 * Nothing here identifies a clinic, a person, or a network address.
 */
export const telemetrySettings = pgTable(
  "telemetry_settings",
  {
    ...baseColumns(),
    singleton: boolean("singleton").notNull().default(true),
    instanceId: uuid("instance_id").notNull().defaultRandom(),
    sharingEnabled: boolean("sharing_enabled").notNull().default(false),
    sharingChangedAt: timestamp("sharing_changed_at", { withTimezone: true }),
    lastAttemptAt: timestamp("last_attempt_at", { withTimezone: true }),
    lastSentAt: timestamp("last_sent_at", { withTimezone: true }),
    lastStatus: varchar("last_status", { length: 16 }),
  },
  (table) => ({
    singletonUq: uniqueIndex("telemetry_settings_singleton_uq").on(
      table.singleton,
    ),
    singletonCheck: check(
      "telemetry_settings_singleton_check",
      sql`${table.singleton}`,
    ),
    lastStatusCheck: check(
      "telemetry_settings_last_status_check",
      sql`${table.lastStatus} is null or ${table.lastStatus} in ('sent', 'failed')`,
    ),
  }),
);

/**
 * Anonymous pings received from self-hosted installations that opted in.
 * Keyed by the installation's random instance id; only bucketed counts,
 * version, chosen country, and module booleans are kept. No IP address,
 * name, email, or free text is ever stored.
 */
export const telemetryInstances = pgTable(
  "telemetry_instances",
  {
    ...baseColumns(),
    instanceId: uuid("instance_id").notNull(),
    firstSeenAt: timestamp("first_seen_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    lastSeenAt: timestamp("last_seen_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    pingCount: integer("ping_count").notNull().default(1),
    schemaVersion: integer("schema_version").notNull(),
    appVersion: varchar("app_version", { length: 32 }).notNull(),
    appCommit: varchar("app_commit", { length: 40 }),
    nodeVersion: varchar("node_version", { length: 16 }),
    country: varchar("country", { length: 2 }),
    counts: jsonb("counts").notNull().default({}),
    modules: jsonb("modules").notNull().default({}),
  },
  (table) => ({
    instanceUq: uniqueIndex("telemetry_instances_instance_uq").on(
      table.instanceId,
    ),
    lastSeenIdx: index("telemetry_instances_last_seen_idx").on(
      table.lastSeenAt,
    ),
    countryCheck: check(
      "telemetry_instances_country_check",
      sql`${table.country} is null or ${table.country} ~ '^[A-Z]{2}$'`,
    ),
  }),
);
