"use client";

import { Activity, Globe2 } from "lucide-react";
import { trpc } from "@/lib/trpc";

const regionNames =
  typeof Intl !== "undefined" && "DisplayNames" in Intl
    ? new Intl.DisplayNames(["en"], { type: "region" })
    : null;

export function countryLabel(code: string): string {
  if (!/^[A-Z]{2}$/.test(code)) return code;
  try {
    return regionNames?.of(code) ?? code;
  } catch {
    return code;
  }
}

function Stat({
  label,
  value,
  detail,
}: {
  label: string;
  value: number;
  detail: string;
}) {
  return (
    <div className="rounded-md border border-border bg-background p-3">
      <p className="text-xs text-muted-foreground">{label}</p>
      <p className="mt-1 font-heading text-2xl font-bold">{value}</p>
      <p className="mt-0.5 text-xs text-muted-foreground">{detail}</p>
    </div>
  );
}

/**
 * Weekly and monthly active staff and practices on OpenVPM Cloud, and
 * signups and active practices by the country each clinic chose.
 */
export function PlatformActivityPanel() {
  const { data, error } = trpc.platformActivity.activity.useQuery(undefined, {
    retry: false,
  });

  return (
    <section className="mt-6 rounded-lg border border-border bg-card p-5">
      <div className="flex items-center gap-2 text-muted-foreground">
        <Activity className="h-4 w-4" />
        <h3 className="text-sm">Active users and practices</h3>
      </div>
      <p className="mt-2 text-xs text-muted-foreground">
        From each account&apos;s last signed-in request, recorded at most once
        an hour. Excluded test practices are left out. A clinic that never
        chose its country shows as Unknown.
      </p>
      {error ? (
        <p className="mt-3 text-sm text-red-700">
          Could not load activity: {error.message}
        </p>
      ) : !data ? (
        <p className="mt-3 text-sm text-muted-foreground">Loading…</p>
      ) : (
        <>
          <div className="mt-4 grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            <Stat
              label="Weekly active users"
              value={data.users.active7d}
              detail={`of ${data.users.total} staff accounts`}
            />
            <Stat
              label="Monthly active users"
              value={data.users.active30d}
              detail="active in the last 30 days"
            />
            <Stat
              label="Weekly active practices"
              value={data.practices.active7d}
              detail={`of ${data.practices.total} practices`}
            />
            <Stat
              label="Monthly active practices"
              value={data.practices.active30d}
              detail="active in the last 30 days"
            />
          </div>
          <div className="mt-4 flex items-center gap-2 text-muted-foreground">
            <Globe2 className="h-4 w-4" />
            <h4 className="text-sm">By country</h4>
          </div>
          {data.byCountry.length === 0 ? (
            <p className="mt-2 text-sm text-muted-foreground">
              No practices yet.
            </p>
          ) : (
            <div className="mt-2 overflow-x-auto rounded-md border border-border">
              <table className="w-full text-sm">
                <thead>
                  <tr className="border-b border-border bg-muted/30 text-left text-muted-foreground">
                    <th className="px-3 py-2 font-medium">Country</th>
                    <th className="px-3 py-2 text-right font-medium">
                      Signups (30 days)
                    </th>
                    <th className="px-3 py-2 text-right font-medium">
                      Signups (all time)
                    </th>
                    <th className="px-3 py-2 text-right font-medium">
                      Active (7 days)
                    </th>
                    <th className="px-3 py-2 text-right font-medium">
                      Active (30 days)
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border">
                  {data.byCountry.map((row) => (
                    <tr key={row.country}>
                      <td className="px-3 py-2">{countryLabel(row.country)}</td>
                      <td className="px-3 py-2 text-right tabular-nums">
                        {row.signups30d}
                      </td>
                      <td className="px-3 py-2 text-right tabular-nums">
                        {row.signupsTotal}
                      </td>
                      <td className="px-3 py-2 text-right tabular-nums">
                        {row.activePractices7d}
                      </td>
                      <td className="px-3 py-2 text-right tabular-nums">
                        {row.activePractices30d}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </>
      )}
    </section>
  );
}
