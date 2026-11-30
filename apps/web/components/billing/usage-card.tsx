"use client";

import { cn } from "@/lib/utils";

export interface UsageCardUnit {
  unit: string;
  label: string;
  used: number;
  limit: number | null;
  trial: boolean;
  perLocation: number;
  locations: number;
  overagePriceUsd: number;
  overageUnits: number;
  overageUsd: number;
  projectedOverageUnits: number;
  projectedOverageUsd: number;
  warning: number;
}

export interface UsageCardData {
  periodStart: string;
  periodEnd: string;
  trial: boolean;
  /** False until usage above the allowance is charged; overage is then left out. */
  overageBilled: boolean;
  units: UsageCardUnit[];
}

function formatDate(value: string): string {
  return new Date(value).toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    year: "numeric",
  });
}

function formatUsd(value: number): string {
  return new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: "USD",
  }).format(value);
}

function UnitMeter({
  unit,
  overageBilled,
}: {
  unit: UsageCardUnit;
  overageBilled: boolean;
}) {
  const limit = unit.limit ?? 0;
  const percent = limit > 0 ? Math.min(100, Math.round((unit.used / limit) * 100)) : 0;
  const unavailable = unit.trial && limit === 0;
  return (
    <div className="rounded-md border border-border bg-background p-4">
      <div className="flex items-baseline justify-between gap-2">
        <h4 className="text-sm font-medium">{unit.label}</h4>
        <p className="text-xs text-muted-foreground">
          {unavailable
            ? "After first paid invoice"
            : unit.trial
              ? "Trial limit"
              : `${unit.perLocation.toLocaleString()} × ${unit.locations} location${unit.locations === 1 ? "" : "s"}`}
        </p>
      </div>
      {unavailable ? (
        <p className="mt-2 text-sm text-muted-foreground">
          Texting starts after your first paid invoice. Everything else in your
          trial keeps working.
        </p>
      ) : (
        <>
          <p className="mt-2 font-heading text-xl font-semibold">
            {unit.used.toLocaleString()}
            <span className="text-sm font-normal text-muted-foreground">
              {" "}
              of {limit.toLocaleString()} {unit.trial ? "in your trial" : "included"}
            </span>
          </p>
          <div
            className="mt-2 h-2 overflow-hidden rounded-full bg-muted"
            role="progressbar"
            aria-label={`${unit.label} used`}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={percent}
          >
            <div
              className={cn(
                "h-full rounded-full",
                unit.warning >= 100
                  ? "bg-amber-500"
                  : unit.warning >= 80
                    ? "bg-sky-500"
                    : "bg-primary",
              )}
              style={{ width: `${percent}%` }}
            />
          </div>
          {unit.trial ? (
            <p className="mt-2 text-xs text-muted-foreground">
              {unit.used >= limit
                ? "Used up. More are available when your paid plan starts."
                : "Trials have no overage charges; this stops at the limit."}
            </p>
          ) : !overageBilled ? null : (
            <dl className="mt-2 space-y-0.5 text-xs text-muted-foreground">
              <div className="flex justify-between gap-2">
                <dt>Overage so far</dt>
                <dd>
                  {unit.overageUnits.toLocaleString()} · {formatUsd(unit.overageUsd)}
                </dd>
              </div>
              <div className="flex justify-between gap-2">
                <dt>Projected by period end</dt>
                <dd>{formatUsd(unit.projectedOverageUsd)}</dd>
              </div>
              <div className="flex justify-between gap-2">
                <dt>Above the allowance</dt>
                <dd>{formatUsd(unit.overagePriceUsd)} each</dd>
              </div>
            </dl>
          )}
        </>
      )}
    </div>
  );
}

/**
 * Settings → Plan & Billing: each usage meter for the current usage period,
 * with the allowance (or trial limit), what has been used, and, once overage
 * is charged, the overage accrued and projected at the current pace.
 */
export function UsageCard({ usage }: { usage: UsageCardData }) {
  const metered = usage.units.filter((unit) => unit.limit !== null);
  if (metered.length === 0) return null;
  const projected = metered.reduce((sum, unit) => sum + unit.projectedOverageUsd, 0);
  return (
    <section className="mt-5 border-t border-border pt-4" aria-labelledby="usage-heading">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h3 id="usage-heading" className="text-sm font-semibold">
          {usage.trial ? "Trial usage" : "Usage this period"}
        </h3>
        <p className="text-xs text-muted-foreground">
          {formatDate(usage.periodStart)} – {formatDate(usage.periodEnd)}
        </p>
      </div>
      <div className="mt-3 grid gap-3 sm:grid-cols-3">
        {metered.map((unit) => (
          <UnitMeter key={unit.unit} unit={unit} overageBilled={usage.overageBilled} />
        ))}
      </div>
      {!usage.trial ? (
        <p className="mt-3 text-xs text-muted-foreground">
          {!usage.overageBilled
            ? ""
            : projected > 0
              ? `At the current pace, about ${formatUsd(projected)} of overage will be added to your next invoice. `
              : "No overage expected this period at the current pace. "}
          Usage resets at the start of each period.
        </p>
      ) : null}
    </section>
  );
}
