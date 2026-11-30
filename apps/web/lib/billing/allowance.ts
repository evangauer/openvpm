/**
 * Pure allowance math for hosted usage billing: which usage period an event
 * falls in, how much a clinic's plan includes in it, and how much of an event
 * is overage. No database or Stripe access, so every rule here is unit tested.
 *
 * Rules (numbers live in CLOUD_USAGE_PRICING in ./plans):
 * - A paid Cloud subscription includes `includedPerLocation` × billed
 *   locations of each unit per usage period.
 * - The usage period is the monthly window the allowance resets on: the
 *   overage item's billing period from Stripe (monthly for monthly AND annual
 *   subscriptions), or a monthly window derived from the subscription anchor.
 * - During a trial there is no overage. Each unit has a hard trial cap per
 *   clinic for the whole trial instead (0 = not available in a trial).
 */

import type { UsageUnit } from "@openpims/db";
import {
  CLOUD_USAGE_PRICING,
  TRIAL_DAYS,
  effectiveTier,
  getPlan,
  isTrialActive,
} from "./plans";

const DAY_MS = 24 * 60 * 60 * 1000;

export type UsagePeriodSource =
  | "subscription"
  | "derived"
  | "trial"
  | "calendar";

export interface UsagePeriod {
  start: Date;
  end: Date;
  source: UsagePeriodSource;
}

/** The billing facts a practice row carries for usage decisions. */
export interface PracticeUsageState {
  tier: string | null;
  billingStatus: string | null;
  trialEndsAt: Date | string | null;
  billingCadence: string | null;
  billingPeriodStart: Date | string | null;
  billingPeriodEnd: Date | string | null;
  usagePeriodStart: Date | string | null;
  usagePeriodEnd: Date | string | null;
  billedLocationQuantity: number | null;
}

function toDate(value: Date | string | null | undefined): Date | null {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

function daysInUtcMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
}

/**
 * `anchor` moved by whole calendar months in UTC, keeping its day of month and
 * clamping to the month's last day (Jan 31 → Feb 28 → Mar 31), which is how
 * Stripe advances a billing cycle anchor.
 */
export function addMonthsAnchored(anchor: Date, months: number): Date {
  const totalMonths = anchor.getUTCFullYear() * 12 + anchor.getUTCMonth() + months;
  const year = Math.floor(totalMonths / 12);
  const month = totalMonths - year * 12;
  const day = Math.min(anchor.getUTCDate(), daysInUtcMonth(year, month));
  return new Date(
    Date.UTC(
      year,
      month,
      day,
      anchor.getUTCHours(),
      anchor.getUTCMinutes(),
      anchor.getUTCSeconds(),
      anchor.getUTCMilliseconds(),
    ),
  );
}

/** The monthly window on `anchor`'s grid that contains `at`. */
export function monthlyWindowContaining(
  anchor: Date,
  at: Date,
): { start: Date; end: Date } {
  let k =
    (at.getUTCFullYear() - anchor.getUTCFullYear()) * 12 +
    (at.getUTCMonth() - anchor.getUTCMonth());
  // Step at most a couple of times to correct for day-of-month and clamping.
  while (addMonthsAnchored(anchor, k).getTime() > at.getTime()) k--;
  while (addMonthsAnchored(anchor, k + 1).getTime() <= at.getTime()) k++;
  return { start: addMonthsAnchored(anchor, k), end: addMonthsAnchored(anchor, k + 1) };
}

/** UTC calendar month containing `at` (used before any subscription exists). */
export function calendarMonthPeriod(at: Date): UsagePeriod {
  const start = new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), 1));
  const end = new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth() + 1, 1));
  return { start, end, source: "calendar" };
}

function isOneMonth(start: Date, end: Date): boolean {
  return addMonthsAnchored(start, 1).getTime() === end.getTime();
}

/**
 * Roll a stored period forward (or back) to the monthly window containing
 * `at`. A stored monthly period keeps its own anchor; anything else (a trial,
 * an annual period) hands over to a monthly grid starting at its end.
 */
function windowFromStored(start: Date, end: Date, at: Date): { start: Date; end: Date } {
  if (at.getTime() >= start.getTime() && at.getTime() < end.getTime()) {
    return { start, end };
  }
  if (isOneMonth(start, end) || at.getTime() < start.getTime()) {
    return monthlyWindowContaining(start, at);
  }
  return monthlyWindowContaining(end, at);
}

/** The usage period an event at `at` counts in. */
export function resolveUsagePeriod(
  state: PracticeUsageState,
  at: Date = new Date(),
): UsagePeriod {
  const trialEnd = toDate(state.trialEndsAt);
  if (trialEnd && isTrialActive(state.billingStatus, trialEnd, at)) {
    const stored = toDate(state.usagePeriodStart);
    const fallbackStart = new Date(trialEnd.getTime() - TRIAL_DAYS * DAY_MS);
    const start =
      stored && stored.getTime() <= at.getTime() && stored.getTime() < trialEnd.getTime()
        ? stored
        : fallbackStart;
    return { start, end: trialEnd, source: "trial" };
  }

  const usageStart = toDate(state.usagePeriodStart);
  const usageEnd = toDate(state.usagePeriodEnd);
  if (usageStart && usageEnd && usageEnd.getTime() > usageStart.getTime()) {
    const window = windowFromStored(usageStart, usageEnd, at);
    const exact =
      window.start.getTime() === usageStart.getTime() &&
      window.end.getTime() === usageEnd.getTime();
    return { ...window, source: exact ? "subscription" : "derived" };
  }

  const billingStart = toDate(state.billingPeriodStart);
  const billingEnd = toDate(state.billingPeriodEnd);
  if (billingStart && billingEnd && billingEnd.getTime() > billingStart.getTime()) {
    const window =
      state.billingCadence === "year"
        ? monthlyWindowContaining(billingStart, at)
        : windowFromStored(billingStart, billingEnd, at);
    return { ...window, source: "derived" };
  }

  return calendarMonthPeriod(at);
}

/** Billed locations for allowance scaling (never below one). */
export function billedLocations(
  state: Pick<PracticeUsageState, "billedLocationQuantity">,
  fallbackLocationCount = 1,
): number {
  const billed = state.billedLocationQuantity;
  if (typeof billed === "number" && Number.isFinite(billed) && billed > 0) {
    return Math.floor(billed);
  }
  return Math.max(1, Math.floor(fallbackLocationCount));
}

export interface UnitAllowance {
  unit: UsageUnit;
  /** In a trial: the hard cap. Otherwise: the included allowance. */
  limit: number;
  /** True while trialing: `limit` is a hard stop and nothing is overage. */
  trial: boolean;
  /** Units per location (paid) or per clinic (trial). */
  perLocation: number;
  locations: number;
  overagePriceUsd: number;
}

/**
 * What the practice's plan includes (or caps) for `unit` right now. null means
 * the plan has no metered usage at all (custom contracts, lapsed fallback).
 */
export function unitAllowance(
  unit: UsageUnit,
  state: PracticeUsageState,
  options: { at?: Date; fallbackLocationCount?: number } = {},
): UnitAllowance | null {
  const at = options.at ?? new Date();
  const tier = effectiveTier(state.tier, state.billingStatus, state.trialEndsAt, at);
  const pricing = getPlan(tier).usage?.[unit];
  if (!pricing) return null;
  const trial = isTrialActive(state.billingStatus, state.trialEndsAt, at);
  const locations = billedLocations(state, options.fallbackLocationCount);
  if (trial) {
    return {
      unit,
      limit: pricing.trialCap,
      trial: true,
      perLocation: pricing.trialCap,
      locations,
      overagePriceUsd: 0,
    };
  }
  return {
    unit,
    limit: pricing.includedPerLocation * locations,
    trial: false,
    perLocation: pricing.includedPerLocation,
    locations,
    overagePriceUsd: pricing.overagePriceUsd,
  };
}

function nonNegativeInt(value: number): number {
  return Number.isFinite(value) ? Math.max(0, Math.floor(value)) : 0;
}

/**
 * The part of one event above the allowance, given what the period had used
 * before it. Summing this over a period's events always equals
 * max(0, total − allowance), whatever order the events arrive in.
 */
export function overageForEvent(
  usedBefore: number,
  quantity: number,
  allowance: number,
): number {
  const before = nonNegativeInt(usedBefore);
  const q = nonNegativeInt(quantity);
  const limit = nonNegativeInt(allowance);
  return Math.max(0, before + q - limit) - Math.max(0, before - limit);
}

/** Overage units the period has accrued so far. */
export function overageUnits(used: number, allowance: number): number {
  return Math.max(0, nonNegativeInt(used) - nonNegativeInt(allowance));
}

/** Dollars for `units` of overage, rounded to cents. */
export function overageUsd(unit: UsageUnit, units: number): number {
  const cents = Math.round(
    nonNegativeInt(units) * CLOUD_USAGE_PRICING[unit].overagePriceUsd * 100,
  );
  return cents / 100;
}

/**
 * Overage at the current pace by the end of the period: used so far, scaled
 * linearly to the full period. Never less than the overage already accrued.
 */
export function projectedOverageUnits(
  used: number,
  allowance: number,
  period: { start: Date; end: Date },
  at: Date = new Date(),
): number {
  const total = period.end.getTime() - period.start.getTime();
  const elapsed = Math.min(Math.max(at.getTime() - period.start.getTime(), 0), total);
  const accrued = overageUnits(used, allowance);
  // Too early in the period to extrapolate sensibly: report what has accrued.
  if (total <= 0 || elapsed < Math.min(DAY_MS, total)) return accrued;
  const projectedUse = Math.ceil((nonNegativeInt(used) * total) / elapsed);
  return Math.max(accrued, overageUnits(projectedUse, allowance));
}

export type UsageWarningLevel = 0 | 80 | 100;

/** Which warning threshold `used` has reached against `limit`. */
export function usageWarningLevel(used: number, limit: number): UsageWarningLevel {
  if (limit <= 0) return 0;
  if (used >= limit) return 100;
  if (used >= Math.ceil(limit * 0.8)) return 80;
  return 0;
}
