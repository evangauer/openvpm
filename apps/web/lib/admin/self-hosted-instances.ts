import { sql } from "drizzle-orm";
import type { Database } from "@openpims/db/client";
import { rowsFromExecute } from "@/lib/db/execute-rows";
import { TELEMETRY_MODULES } from "@/lib/telemetry/payload";
import { withSystem } from "@/lib/tenant-db";
import { UNKNOWN_COUNTRY } from "./platform-activity";

export const SELF_HOSTED_ACTIVE_DAYS = 30;

export interface SelfHostedInstanceSummary {
  asOf: string;
  total: number;
  active30d: number;
  new30d: number;
  byCountry: Array<{ country: string; instances: number }>;
  byVersion: Array<{ version: string; instances: number }>;
  modules: Array<{ key: string; label: string; instances: number }>;
}

type Numeric = number | string;

/**
 * Self-hosted installations that sent an anonymous ping in the last 30 days,
 * by the country they chose and by OpenVPM version, plus how many use each
 * module. Only opted-in installations ever appear here.
 */
export async function loadSelfHostedInstanceSummary(
  db: Database,
  asOf: Date = new Date(),
): Promise<SelfHostedInstanceSummary> {
  const at = asOf.toISOString();
  const since = sql`${at}::timestamptz - (${SELF_HOSTED_ACTIVE_DAYS} * interval '1 day')`;
  const results = await withSystem(db, async (tx) => {
    const totals = await tx.execute(sql`
      select
        count(*)::int as "total",
        count(*) filter (where last_seen_at >= ${since})::int as "active30d",
        count(*) filter (where first_seen_at >= ${since})::int as "new30d"
      from telemetry_instances
      where deleted_at is null
    `);
    const byCountry = await tx.execute(sql`
      select coalesce(country, ${UNKNOWN_COUNTRY}) as "country",
        count(*)::int as "instances"
      from telemetry_instances
      where deleted_at is null and last_seen_at >= ${since}
      group by 1
      order by 2 desc, 1 asc
    `);
    const byVersion = await tx.execute(sql`
      select app_version as "version", count(*)::int as "instances"
      from telemetry_instances
      where deleted_at is null and last_seen_at >= ${since}
      group by 1
      order by 2 desc, 1 desc
    `);
    const modules = await tx.execute(sql`
      select m.key as "key", count(*)::int as "instances"
      from telemetry_instances t
      cross join lateral jsonb_each(t.modules) as m(key, value)
      where t.deleted_at is null
        and t.last_seen_at >= ${since}
        and m.value = 'true'::jsonb
      group by 1
    `);
    return { totals, byCountry, byVersion, modules };
  });

  const [totals] = rowsFromExecute<{
    total: Numeric;
    active30d: Numeric;
    new30d: Numeric;
  }>(results.totals);
  const moduleCounts = new Map(
    rowsFromExecute<{ key: string; instances: Numeric }>(results.modules).map(
      (row) => [row.key, Number(row.instances)],
    ),
  );

  return {
    asOf: at,
    total: Number(totals?.total ?? 0),
    active30d: Number(totals?.active30d ?? 0),
    new30d: Number(totals?.new30d ?? 0),
    byCountry: rowsFromExecute<{ country: string; instances: Numeric }>(
      results.byCountry,
    ).map((row) => ({ country: row.country, instances: Number(row.instances) })),
    byVersion: rowsFromExecute<{ version: string; instances: Numeric }>(
      results.byVersion,
    ).map((row) => ({ version: row.version, instances: Number(row.instances) })),
    modules: TELEMETRY_MODULES.map(({ key, label }) => ({
      key,
      label,
      instances: moduleCounts.get(key) ?? 0,
    })).sort((a, b) => b.instances - a.instances),
  };
}
