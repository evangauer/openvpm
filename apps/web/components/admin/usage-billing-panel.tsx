"use client";

import { useState } from "react";
import { Gauge } from "lucide-react";
import { trpc } from "@/lib/trpc";
import { cn } from "@/lib/utils";

const WINDOWS = [7, 30, 90] as const;

function usd(value: number): string {
  return new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: "USD",
    maximumFractionDigits: value >= 100 ? 0 : 2,
  }).format(value);
}

function Stat({ label, value, detail }: { label: string; value: string; detail?: string }) {
  return (
    <div className="rounded-md border border-border bg-background p-3">
      <p className="text-xs text-muted-foreground">{label}</p>
      <p className="mt-1 font-heading text-xl font-bold">{value}</p>
      {detail ? <p className="mt-0.5 text-xs text-muted-foreground">{detail}</p> : null}
    </div>
  );
}

/**
 * Hosted usage billing for operators: usage and overage by unit, overage that
 * has not reached Stripe yet, provider cost against revenue, and the monthly
 * versus annual split.
 */
export function UsageBillingPanel() {
  const [days, setDays] = useState<(typeof WINDOWS)[number]>(30);
  const { data, error, isLoading } = trpc.usageBillingAdmin.report.useQuery(
    { days },
    { retry: false },
  );

  return (
    <section className="mt-6 rounded-lg border border-border bg-card p-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2 text-muted-foreground">
          <Gauge className="h-4 w-4" />
          <h3 className="text-sm">Usage billing</h3>
        </div>
        <div className="flex gap-1" role="group" aria-label="Window">
          {WINDOWS.map((window) => (
            <button
              key={window}
              type="button"
              onClick={() => setDays(window)}
              aria-pressed={days === window}
              className={cn(
                "rounded-md border px-2 py-1 text-xs",
                days === window
                  ? "border-primary bg-primary text-primary-foreground"
                  : "border-border text-muted-foreground hover:bg-muted",
              )}
            >
              {window} days
            </button>
          ))}
        </div>
      </div>
      <p className="mt-2 text-xs text-muted-foreground">
        Usage that happened in the last {days} days. Cost is the provider cost
        estimate recorded with each AI response and text; revenue is the base
        subscription price for the window plus overage. Excluded test practices
        are left out.
      </p>

      {error ? (
        <p className="mt-3 text-sm text-red-700">Could not load usage billing: {error.message}</p>
      ) : isLoading || !data ? (
        <p className="mt-3 text-sm text-muted-foreground">Loading…</p>
      ) : (
        <>
          <div className="mt-4 grid gap-3 sm:grid-cols-4">
            <Stat
              label="Base revenue (window)"
              value={usd(data.totals.baseRevenueInWindowUsd)}
            />
            <Stat label="Overage (window)" value={usd(data.totals.overageUsd)} />
            <Stat
              label="Estimated provider cost"
              value={usd(data.totals.estimatedCostUsd)}
              detail={
                data.totals.costShare === null
                  ? "No revenue in window"
                  : `${Math.round(data.totals.costShare * 1000) / 10}% of revenue`
              }
            />
            <Stat
              label="Overage not yet sent"
              value={data.meterQueue.pendingUnits.toLocaleString()}
              detail={`${data.meterQueue.pendingRows} events queued · ${data.meterQueue.sentInWindow} sent in window`}
            />
          </div>

          <div className="mt-4 overflow-x-auto">
            <table className="w-full text-left text-sm">
              <thead className="text-xs text-muted-foreground">
                <tr>
                  <th className="py-1 pr-3 font-medium">Unit</th>
                  <th className="py-1 pr-3 font-medium">Used</th>
                  <th className="py-1 pr-3 font-medium">Overage units</th>
                  <th className="py-1 pr-3 font-medium">Overage</th>
                  <th className="py-1 pr-3 font-medium">Est. cost</th>
                  <th className="py-1 font-medium">Events without cost</th>
                </tr>
              </thead>
              <tbody>
                {data.units.map((unit) => (
                  <tr key={unit.unit} className="border-t border-border">
                    <td className="py-1.5 pr-3">{unit.label}</td>
                    <td className="py-1.5 pr-3">{unit.billableUnits.toLocaleString()}</td>
                    <td className="py-1.5 pr-3">{unit.overageUnits.toLocaleString()}</td>
                    <td className="py-1.5 pr-3">{usd(unit.overageUsd)}</td>
                    <td className="py-1.5 pr-3">{usd(unit.estimatedCostUsd)}</td>
                    <td className="py-1.5">{unit.eventsWithoutCost.toLocaleString()}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          <div className="mt-4 grid gap-3 sm:grid-cols-2">
            <div>
              <h4 className="text-xs font-medium text-muted-foreground">Monthly and annual</h4>
              <table className="mt-1 w-full text-left text-sm">
                <thead className="text-xs text-muted-foreground">
                  <tr>
                    <th className="py-1 pr-3 font-medium">Plan</th>
                    <th className="py-1 pr-3 font-medium">Paying</th>
                    <th className="py-1 pr-3 font-medium">Locations</th>
                    <th className="py-1 pr-3 font-medium">Trialing</th>
                    <th className="py-1 pr-3 font-medium">Base / month</th>
                    <th className="py-1 font-medium">Overage</th>
                  </tr>
                </thead>
                <tbody>
                  {data.cadences.map((row) => (
                    <tr key={row.cadence} className="border-t border-border">
                      <td className="py-1.5 pr-3">
                        {row.cadence === "month" ? "Monthly" : row.cadence === "year" ? "Annual" : "Not yet known"}
                      </td>
                      <td className="py-1.5 pr-3">{row.payingPractices}</td>
                      <td className="py-1.5 pr-3">{row.payingLocations}</td>
                      <td className="py-1.5 pr-3">{row.trialingPractices}</td>
                      <td className="py-1.5 pr-3">{usd(row.baseMonthlyRevenueUsd)}</td>
                      <td className="py-1.5">{usd(row.overageUsd)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <div>
              <h4 className="text-xs font-medium text-muted-foreground">Unsent overage</h4>
              <ul className="mt-1 space-y-1 text-sm">
                <li>Queued for Stripe: {data.meterQueue.pendingRows}</li>
                <li>
                  Before the subscription had overage prices (not billable):{" "}
                  {data.meterQueue.beforeAttachedRows}
                </li>
                <li>Older than Stripe accepts (35 days): {data.meterQueue.tooOldRows}</li>
                <li>Held for recovery review: {data.meterQueue.heldRows}</li>
                <li>No Stripe customer: {data.meterQueue.noCustomerRows}</li>
              </ul>
            </div>
          </div>

          {data.topPractices.length > 0 ? (
            <div className="mt-4">
              <h4 className="text-xs font-medium text-muted-foreground">
                Top practices by overage
              </h4>
              <table className="mt-1 w-full text-left text-sm">
                <tbody>
                  {data.topPractices.map((practice) => (
                    <tr key={practice.practiceId} className="border-t border-border">
                      <td className="py-1.5 pr-3">{practice.name}</td>
                      <td className="py-1.5 pr-3 text-muted-foreground">
                        {practice.cadence === "year" ? "Annual" : practice.cadence === "month" ? "Monthly" : "—"}
                      </td>
                      <td className="py-1.5 pr-3">{usd(practice.overageUsd)} overage</td>
                      <td className="py-1.5">{usd(practice.estimatedCostUsd)} cost</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : null}
        </>
      )}
    </section>
  );
}
