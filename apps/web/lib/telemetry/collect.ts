import { sql } from "drizzle-orm";
import type { Database } from "@openpims/db/client";
import { telemetrySettings } from "@openpims/db";
import { isAgentConfigured } from "@/lib/agent/runner";
import { rowsFromExecute } from "@/lib/db/execute-rows";
import { CONFIRMED_COUNTRY_SQL } from "@/lib/locale/confirmed-country-sql";
import { withSystem } from "@/lib/tenant-db";
import webPackage from "../../package.json";
import {
  buildTelemetryPayload,
  type TelemetryCountKey,
  type TelemetryModuleKey,
  type TelemetryPayload,
} from "./payload";

export type TelemetrySettingsRow = typeof telemetrySettings.$inferSelect;

/** This installation's settings row, created (sharing off) on first use. */
export async function ensureTelemetrySettings(
  tx: Database,
): Promise<TelemetrySettingsRow> {
  await tx
    .insert(telemetrySettings)
    .values({})
    .onConflictDoNothing({ target: telemetrySettings.singleton });
  const [row] = await tx.select().from(telemetrySettings).limit(1);
  if (!row) throw new Error("Telemetry settings row is unavailable");
  return row;
}

export function openVpmAppVersion(): string {
  return process.env.OPENVPM_VERSION?.trim() || webPackage.version;
}

export function openVpmAppCommit(): string | null {
  return (
    process.env.OPENVPM_COMMIT_SHA?.trim() ||
    process.env.VERCEL_GIT_COMMIT_SHA?.trim() ||
    process.env.SOURCE_COMMIT?.trim() ||
    null
  );
}

interface CountRow {
  practices: number | string;
  locations: number | string;
  staffUsers: number | string;
  activeUsers30d: number | string;
  patients: number | string;
  appointments30d: number | string;
  country: string | null;
}

type ModuleRow = Record<Exclude<TelemetryModuleKey, "aiAssistant">, boolean>;

/**
 * Read the numbers behind a ping. Counts exclude deleted rows and the sample
 * clinic data OpenVPM seeds; modules reflect real use in the last 30 days.
 * The country is the one most practices here explicitly chose (ties go to
 * the oldest practice), or null when none chose. Must run in a
 * system-scoped transaction.
 */
export async function collectTelemetryInputs(tx: Database): Promise<{
  country: string | null;
  counts: Record<TelemetryCountKey, number>;
  modules: Record<TelemetryModuleKey, boolean>;
}> {
  const countResult = await tx.execute(sql`
    with live as (
      select p.id, p.settings, p.created_at, ${CONFIRMED_COUNTRY_SQL} as country
      from practices p
      where p.deleted_at is null
    )
    select
      (select count(*) from live)::int as "practices",
      (select count(*) from locations l join live on live.id = l.practice_id
        where l.deleted_at is null)::int as "locations",
      (select count(*) from users u join live on live.id = u.practice_id
        where u.deleted_at is null)::int as "staffUsers",
      (select count(*) from users u join live on live.id = u.practice_id
        where u.deleted_at is null
          and u.last_active_at >= now() - interval '30 days')::int as "activeUsers30d",
      (select count(*) from patients pt join live on live.id = pt.practice_id
        where pt.deleted_at is null
          and not (coalesce(live.settings -> 'demoData' -> 'patientIds', '[]'::jsonb)
            @> to_jsonb(pt.id::text)))::int as "patients",
      (select count(*) from appointments a join live on live.id = a.practice_id
        where a.deleted_at is null
          and a.start_time >= now() - interval '30 days'
          and a.start_time < now()
          and not (coalesce(live.settings -> 'demoData' -> 'appointmentIds', '[]'::jsonb)
            @> to_jsonb(a.id::text)))::int as "appointments30d",
      (select country from live where country is not null
        group by country
        order by count(*) desc, min(created_at) asc, country asc
        limit 1) as "country"
  `);
  const [counts] = rowsFromExecute<CountRow>(countResult);

  const moduleResult = await tx.execute(sql`
    with live as (
      select p.id, p.settings from practices p where p.deleted_at is null
    ), since as (select now() - interval '30 days' as at)
    select
      exists (select 1 from appointments a join live on live.id = a.practice_id
        where a.deleted_at is null and a.created_at >= (select at from since)
          and not (coalesce(live.settings -> 'demoData' -> 'appointmentIds', '[]'::jsonb)
            @> to_jsonb(a.id::text))) as "scheduling",
      exists (select 1 from soap_notes n join live on live.id = n.practice_id
        where n.deleted_at is null and n.created_at >= (select at from since)
          and not (coalesce(live.settings -> 'demoData' -> 'soapNoteIds', '[]'::jsonb)
            @> to_jsonb(n.id::text))) as "medicalRecords",
      exists (select 1 from invoices i join live on live.id = i.practice_id
        where i.deleted_at is null and i.created_at >= (select at from since)
          and not (coalesce(live.settings -> 'demoData' -> 'invoiceIds', '[]'::jsonb)
            @> to_jsonb(i.id::text))) as "invoicing",
      exists (select 1 from inventory_stock_adjustments x join live on live.id = x.practice_id
        where x.created_at >= (select at from since)) as "inventory",
      exists (select 1 from wellness_enrollments w join live on live.id = w.practice_id
        where w.deleted_at is null and w.status = 'active') as "wellnessPlans",
      exists (select 1 from communications c join live on live.id = c.practice_id
        where c.deleted_at is null and c.channel = 'email' and c.direction = 'outbound'
          and c.created_at >= (select at from since)) as "emailMessages",
      exists (select 1 from communications c join live on live.id = c.practice_id
        where c.deleted_at is null and c.channel = 'sms' and c.direction = 'outbound'
          and c.created_at >= (select at from since)) as "textMessages",
      exists (select 1 from portal_sessions s join live on live.id = s.practice_id
        where s.created_at >= (select at from since)) as "clientPortal",
      exists (select 1 from booking_pages b join live on live.id = b.practice_id
        where b.deleted_at is null and b.published) as "onlineBooking",
      exists (select 1 from lab_report_receipts r join live on live.id = r.practice_id
        where r.created_at >= (select at from since)) as "labReportImport",
      exists (select 1 from controlled_substance_log cs join live on live.id = cs.practice_id
        where cs.deleted_at is null and cs.created_at >= (select at from since)) as "controlledSubstances",
      exists (select 1 from treatment_plans tp join live on live.id = tp.practice_id
        where tp.deleted_at is null and tp.created_at >= (select at from since)) as "treatmentPlans",
      exists (select 1 from consent_requests cr join live on live.id = cr.practice_id
        where cr.deleted_at is null and cr.created_at >= (select at from since)) as "consentForms",
      exists (select 1 from scribe_recordings sr join live on live.id = sr.practice_id
        where sr.created_at >= (select at from since)) as "scribe",
      exists (select 1 from api_keys k join live on live.id = k.practice_id
        where k.deleted_at is null) as "apiAccess",
      exists (select 1 from webhooks wh join live on live.id = wh.practice_id
        where wh.deleted_at is null and wh.active) as "webhooks"
  `);
  const [modules] = rowsFromExecute<ModuleRow>(moduleResult);

  return {
    country: counts?.country ?? null,
    counts: {
      practices: Number(counts?.practices ?? 0),
      locations: Number(counts?.locations ?? 0),
      staffUsers: Number(counts?.staffUsers ?? 0),
      activeUsers30d: Number(counts?.activeUsers30d ?? 0),
      patients: Number(counts?.patients ?? 0),
      appointments30d: Number(counts?.appointments30d ?? 0),
    },
    modules: {
      ...(Object.fromEntries(
        Object.entries(modules ?? {}).map(([key, value]) => [
          key,
          value === true,
        ]),
      ) as ModuleRow),
      aiAssistant: isAgentConfigured(),
    },
  };
}

/** The exact JSON this installation would send right now. */
export async function buildLocalTelemetryPayload(
  database: Database,
): Promise<{ settings: TelemetrySettingsRow; payload: TelemetryPayload }> {
  return withSystem(database, async (tx) => {
    const settings = await ensureTelemetrySettings(tx);
    const inputs = await collectTelemetryInputs(tx);
    return {
      settings,
      payload: buildTelemetryPayload({
        instanceId: settings.instanceId,
        appVersion: openVpmAppVersion(),
        appCommit: openVpmAppCommit(),
        nodeVersion: process.versions.node,
        ...inputs,
      }),
    };
  });
}
