import { sql } from "drizzle-orm";
import type { Database } from "@openpims/db/client";
import { rowsFromExecute } from "@/lib/db/execute-rows";
import { CONFIRMED_COUNTRY_SQL } from "@/lib/locale/confirmed-country-sql";
import { withSystem } from "@/lib/tenant-db";

/** Shown for clinics that never explicitly chose a country. */
export const UNKNOWN_COUNTRY = "Unknown";

export interface PlatformActivityCountry {
  country: string;
  signups30d: number;
  signupsTotal: number;
  activePractices7d: number;
  activePractices30d: number;
}

export interface PlatformActivity {
  asOf: string;
  users: { total: number; active7d: number; active30d: number };
  practices: { total: number; active7d: number; active30d: number };
  byCountry: PlatformActivityCountry[];
}

type Numeric = number | string;

interface UserRow {
  total: Numeric;
  active7d: Numeric;
  active30d: Numeric;
}

interface CountryRow {
  country: string;
  signups30d: Numeric;
  signupsTotal: Numeric;
  activePractices7d: Numeric;
  activePractices30d: Numeric;
}

/**
 * Weekly and monthly active staff and practices on OpenVPM Cloud, with
 * signups by the country each clinic chose. Activity comes from the hourly
 * `last_active_at` markers; internal and test practices marked
 * analyticsExcluded are left out, as are deleted practices and users.
 */
export async function loadPlatformActivity(
  db: Database,
  asOf: Date = new Date(),
): Promise<PlatformActivity> {
  const at = asOf.toISOString();
  const { userResult, countryResult } = await withSystem(db, async (tx) => {
    const userResult = await tx.execute(sql`
      select
        count(*)::int as "total",
        count(*) filter (
          where u.last_active_at >= ${at}::timestamptz - interval '7 days'
        )::int as "active7d",
        count(*) filter (
          where u.last_active_at >= ${at}::timestamptz - interval '30 days'
        )::int as "active30d"
      from users u
      join practices p on p.id = u.practice_id
      where u.deleted_at is null
        and p.deleted_at is null
        and p.settings ->> 'analyticsExcluded' is distinct from 'true'
    `);
    const countryResult = await tx.execute(sql`
      with live as (
        select
          p.created_at,
          p.last_active_at,
          coalesce(${CONFIRMED_COUNTRY_SQL}, ${UNKNOWN_COUNTRY}) as country
        from practices p
        where p.deleted_at is null
          and p.settings ->> 'analyticsExcluded' is distinct from 'true'
      )
      select
        country,
        count(*) filter (
          where created_at >= ${at}::timestamptz - interval '30 days'
        )::int as "signups30d",
        count(*)::int as "signupsTotal",
        count(*) filter (
          where last_active_at >= ${at}::timestamptz - interval '7 days'
        )::int as "activePractices7d",
        count(*) filter (
          where last_active_at >= ${at}::timestamptz - interval '30 days'
        )::int as "activePractices30d"
      from live
      group by country
      order by "activePractices30d" desc, "signupsTotal" desc, country asc
    `);
    return { userResult, countryResult };
  });

  const [userRow] = rowsFromExecute<UserRow>(userResult);
  const byCountry = rowsFromExecute<CountryRow>(countryResult).map((row) => ({
    country: row.country,
    signups30d: Number(row.signups30d),
    signupsTotal: Number(row.signupsTotal),
    activePractices7d: Number(row.activePractices7d),
    activePractices30d: Number(row.activePractices30d),
  }));
  const sum = (pick: (row: PlatformActivityCountry) => number) =>
    byCountry.reduce((total, row) => total + pick(row), 0);

  return {
    asOf: at,
    users: {
      total: Number(userRow?.total ?? 0),
      active7d: Number(userRow?.active7d ?? 0),
      active30d: Number(userRow?.active30d ?? 0),
    },
    practices: {
      total: sum((row) => row.signupsTotal),
      active7d: sum((row) => row.activePractices7d),
      active30d: sum((row) => row.activePractices30d),
    },
    byCountry,
  };
}
