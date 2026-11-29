"use client";

import { Server } from "lucide-react";
import { trpc } from "@/lib/trpc";
import { countryLabel } from "./platform-activity-panel";

function CountTable({
  heading,
  rows,
}: {
  heading: string;
  rows: Array<{ label: string; instances: number }>;
}) {
  return (
    <div className="overflow-x-auto rounded-md border border-border">
      <table className="w-full text-sm">
        <thead>
          <tr className="border-b border-border bg-muted/30 text-left text-muted-foreground">
            <th className="px-3 py-2 font-medium">{heading}</th>
            <th className="px-3 py-2 text-right font-medium">Installations</th>
          </tr>
        </thead>
        <tbody className="divide-y divide-border">
          {rows.map((row) => (
            <tr key={row.label}>
              <td className="px-3 py-2">{row.label}</td>
              <td className="px-3 py-2 text-right tabular-nums">
                {row.instances}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/**
 * Self-hosted installations that opted in to anonymous usage statistics and
 * sent a ping in the last 30 days, by country and by version.
 */
export function SelfHostedInstancesPanel() {
  const { data, error } = trpc.platformActivity.selfHostedInstances.useQuery(
    undefined,
    { retry: false },
  );

  return (
    <section className="mt-6 rounded-lg border border-border bg-card p-5">
      <div className="flex items-center gap-2 text-muted-foreground">
        <Server className="h-4 w-4" />
        <h3 className="text-sm">Self-hosted installations</h3>
      </div>
      <p className="mt-2 text-xs text-muted-foreground">
        Only installations whose administrator turned on anonymous usage
        statistics. Each sends at most one ping a day with bucketed counts; no
        names, addresses, or clinical data.
      </p>
      {error ? (
        <p className="mt-3 text-sm text-red-700">
          Could not load installations: {error.message}
        </p>
      ) : !data ? (
        <p className="mt-3 text-sm text-muted-foreground">Loading…</p>
      ) : (
        <>
          <p className="mt-3 text-sm">
            <span className="font-heading text-2xl font-bold">
              {data.active30d}
            </span>{" "}
            active in the last 30 days
            <span className="text-muted-foreground">
              {" "}
              · {data.new30d} new · {data.total} ever seen
            </span>
          </p>
          {data.active30d > 0 ? (
            <div className="mt-4 grid gap-4 lg:grid-cols-3">
              <CountTable
                heading="Country"
                rows={data.byCountry.map((row) => ({
                  label: countryLabel(row.country),
                  instances: row.instances,
                }))}
              />
              <CountTable
                heading="Version"
                rows={data.byVersion.map((row) => ({
                  label: row.version,
                  instances: row.instances,
                }))}
              />
              <CountTable
                heading="In use"
                rows={data.modules
                  .filter((row) => row.instances > 0)
                  .map((row) => ({ label: row.label, instances: row.instances }))}
              />
            </div>
          ) : null}
        </>
      )}
    </section>
  );
}
