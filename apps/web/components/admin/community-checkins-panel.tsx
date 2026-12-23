"use client";

import { Globe2 } from "lucide-react";
import { trpc } from "@/lib/trpc";
import { countryLabel } from "./platform-activity-panel";

export function CommunityCheckinsPanel() {
  const { data, error, refetch, isFetching } =
    trpc.platformActivity.communityCheckins.useQuery(undefined, {
      retry: false,
    });
  return (
    <section
      aria-labelledby="checkins-title"
      className="space-y-3 rounded-xl border border-border bg-card p-5"
    >
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2
          id="checkins-title"
          className="flex items-center gap-2 text-lg font-semibold"
        >
          <Globe2 className="size-5 text-teal-700" aria-hidden /> Community
          check-ins
        </h2>
        <button
          type="button"
          className="text-sm font-medium text-teal-700 hover:underline"
          disabled={isFetching}
          onClick={() => void refetch()}
        >
          {isFetching ? "Refreshing…" : "Refresh"}
        </button>
      </div>
      <p className="text-sm text-muted-foreground">
        Voluntary responses may include repeats. They don’t verify a clinic or
        installation. Refresh before reviewing the globe. Only countries with
        map permission may be added from these responses. Keep counts and
        activities private.
      </p>
      {error ? (
        <p role="alert">Couldn’t load check-ins.</p>
      ) : !data ? (
        <p>Loading check-ins…</p>
      ) : !data.length ? (
        <p className="text-sm">No check-ins yet.</p>
      ) : (
        <div className="overflow-x-auto rounded-md border border-border">
          <table className="w-full text-right text-sm tabular-nums">
            <caption className="sr-only">
              Check-ins by country and activity. Map permissions overlap
              activity counts.
            </caption>
            <thead className="bg-muted/30">
              <tr>
                <th scope="col" className="px-3 py-2 text-left">
                  Country
                </th>
                {[
                  "Exploring",
                  "Building",
                  "Piloting",
                  "Running",
                  "Map permissions",
                ].map((name) => (
                  <th
                    scope="col"
                    key={name}
                    className="whitespace-nowrap px-3 py-2"
                  >
                    {name}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody className="divide-y divide-border">
              {data.map((row) => (
                <tr key={row.country}>
                  <th scope="row" className="px-3 py-2 text-left font-medium">
                    {countryLabel(row.country)}
                  </th>
                  <td className="px-3 py-2">{row.exploring}</td>
                  <td className="px-3 py-2">{row.building}</td>
                  <td className="px-3 py-2">{row.piloting}</td>
                  <td className="px-3 py-2">{row.running}</td>
                  <td className="px-3 py-2 font-semibold">
                    {row.mapPermissions}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
