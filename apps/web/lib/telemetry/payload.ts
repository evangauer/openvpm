import { z } from "zod";

/**
 * The exact shape of an anonymous usage ping. Everything here is either a
 * random id, a version string, a two-letter country the clinic chose, a
 * bucket label, or a boolean. docs/telemetry.md documents every field; keep
 * the two in sync and bump TELEMETRY_SCHEMA_VERSION on any change.
 */
export const TELEMETRY_SCHEMA_VERSION = 1;

export const COUNT_BUCKETS = [
  "0",
  "1-5",
  "6-20",
  "21-100",
  "101-1000",
  "1001+",
] as const;
export type CountBucket = (typeof COUNT_BUCKETS)[number];

export function bucketCount(value: number): CountBucket {
  if (!Number.isFinite(value) || value <= 0) return "0";
  if (value <= 5) return "1-5";
  if (value <= 20) return "6-20";
  if (value <= 100) return "21-100";
  if (value <= 1000) return "101-1000";
  return "1001+";
}

export const TELEMETRY_COUNTS = [
  { key: "practices", label: "Practices on this installation" },
  { key: "locations", label: "Locations" },
  { key: "staffUsers", label: "Staff accounts" },
  { key: "activeUsers30d", label: "Staff active in the last 30 days" },
  { key: "patients", label: "Patients" },
  { key: "appointments30d", label: "Appointments in the last 30 days" },
] as const;
export type TelemetryCountKey = (typeof TELEMETRY_COUNTS)[number]["key"];

export const TELEMETRY_MODULES = [
  { key: "scheduling", label: "Appointments booked in the last 30 days" },
  { key: "medicalRecords", label: "SOAP notes written in the last 30 days" },
  { key: "invoicing", label: "Invoices created in the last 30 days" },
  { key: "inventory", label: "Inventory stock adjusted in the last 30 days" },
  { key: "wellnessPlans", label: "Active wellness plan enrollments" },
  { key: "emailMessages", label: "Client emails sent in the last 30 days" },
  { key: "textMessages", label: "Client texts sent in the last 30 days" },
  { key: "clientPortal", label: "Client portal sign-ins in the last 30 days" },
  { key: "onlineBooking", label: "A published online booking page" },
  { key: "labReportImport", label: "Lab reports imported in the last 30 days" },
  {
    key: "controlledSubstances",
    label: "Controlled-substance log entries in the last 30 days",
  },
  { key: "treatmentPlans", label: "Treatment plans created in the last 30 days" },
  { key: "consentForms", label: "Consent forms sent in the last 30 days" },
  { key: "scribe", label: "Scribe recordings in the last 30 days" },
  { key: "aiAssistant", label: "An AI model is configured" },
  { key: "apiAccess", label: "An API key exists" },
  { key: "webhooks", label: "An active webhook exists" },
] as const;
export type TelemetryModuleKey = (typeof TELEMETRY_MODULES)[number]["key"];

export interface TelemetryPayload {
  schemaVersion: typeof TELEMETRY_SCHEMA_VERSION;
  instanceId: string;
  app: { version: string; commit: string | null };
  runtime: { node: string };
  country: string | null;
  counts: Record<TelemetryCountKey, CountBucket>;
  modules: Record<TelemetryModuleKey, boolean>;
}

const VERSION_RE = /^[0-9A-Za-z][0-9A-Za-z.+-]{0,31}$/;
const COMMIT_RE = /^[0-9a-f]{7,40}$/;
const NODE_RE = /^\d{1,3}\.\d{1,3}\.\d{1,3}$/;

/** Sanitize a version string from the environment; null when unusable. */
export function cleanVersion(value: string | null | undefined): string | null {
  const trimmed = value?.trim().replace(/^v/, "");
  return trimmed && VERSION_RE.test(trimmed) ? trimmed : null;
}

/** Short, lowercase commit id, or null when the value is not a git sha. */
export function cleanCommit(value: string | null | undefined): string | null {
  const trimmed = value?.trim().toLowerCase();
  return trimmed && COMMIT_RE.test(trimmed) ? trimmed.slice(0, 12) : null;
}

export function cleanNodeVersion(value: string | null | undefined): string {
  const trimmed = value?.trim().replace(/^v/, "") ?? "";
  return NODE_RE.test(trimmed) ? trimmed : "unknown";
}

export interface TelemetryInputs {
  instanceId: string;
  appVersion: string;
  appCommit: string | null;
  nodeVersion: string;
  country: string | null;
  counts: Record<TelemetryCountKey, number>;
  modules: Record<TelemetryModuleKey, boolean>;
}

/** Turn raw local numbers into the bucketed, anonymous payload. */
export function buildTelemetryPayload(input: TelemetryInputs): TelemetryPayload {
  const country = input.country?.trim().toUpperCase() ?? null;
  return {
    schemaVersion: TELEMETRY_SCHEMA_VERSION,
    instanceId: input.instanceId.toLowerCase(),
    app: {
      version: cleanVersion(input.appVersion) ?? "unknown",
      commit: cleanCommit(input.appCommit),
    },
    runtime: { node: cleanNodeVersion(input.nodeVersion) },
    country: country && /^[A-Z]{2}$/.test(country) ? country : null,
    counts: Object.fromEntries(
      TELEMETRY_COUNTS.map(({ key }) => [key, bucketCount(input.counts[key])]),
    ) as Record<TelemetryCountKey, CountBucket>,
    modules: Object.fromEntries(
      TELEMETRY_MODULES.map(({ key }) => [key, input.modules[key] === true]),
    ) as Record<TelemetryModuleKey, boolean>,
  };
}

const bucketSchema = z.enum(COUNT_BUCKETS);

/**
 * What the ingestion route accepts. Unknown top-level fields are rejected;
 * unknown module names are dropped so an older Cloud can still read a newer
 * installation's ping without storing anything it does not understand.
 */
export const telemetryPingSchema = z
  .object({
    schemaVersion: z.literal(TELEMETRY_SCHEMA_VERSION),
    instanceId: z.string().guid(),
    app: z
      .object({
        version: z.union([z.string().regex(VERSION_RE), z.literal("unknown")]),
        commit: z.string().regex(COMMIT_RE).max(40).nullable(),
      })
      .strict(),
    runtime: z
      .object({
        node: z.union([z.string().regex(NODE_RE), z.literal("unknown")]),
      })
      .strict(),
    country: z
      .string()
      .regex(/^[A-Z]{2}$/)
      .nullable(),
    counts: z
      .object(
        Object.fromEntries(
          TELEMETRY_COUNTS.map(({ key }) => [key, bucketSchema]),
        ) as Record<TelemetryCountKey, typeof bucketSchema>,
      )
      .strict(),
    modules: z
      .record(z.string().regex(/^[a-zA-Z0-9]{1,40}$/), z.boolean())
      .refine((value) => Object.keys(value).length <= 64)
      .transform(
        (value) =>
          Object.fromEntries(
            TELEMETRY_MODULES.map(({ key }) => [key, value[key] === true]),
          ) as Record<TelemetryModuleKey, boolean>,
      ),
  })
  .strict();

export type TelemetryPing = z.output<typeof telemetryPingSchema>;
