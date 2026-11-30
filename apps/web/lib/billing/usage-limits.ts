import { and, eq, isNull } from "drizzle-orm";
import {
  practiceConversionMilestones,
  practices,
  type UsageUnit,
} from "@openpims/db";
import type { Database } from "@openpims/db/client";
import { CLOUD_USAGE_PRICING, billingEnforced } from "./plans";
import { resolveUsagePeriod, unitAllowance } from "./allowance";
import { loadPracticeUsageState, unitUsedInPeriod } from "./usage";

/**
 * Hard stops for hosted usage. A paid subscription is never stopped: usage
 * above the allowance is billed as overage. A trial has no overage, so each
 * unit stops at its trial cap, and texting waits for the first paid invoice.
 * Self-host (HOSTED_BILLING_ENABLED unset) is never stopped.
 */

export class UsageCapReachedError extends Error {
  constructor(
    public readonly unit: UsageUnit,
    message: string,
  ) {
    super(message);
    this.name = "UsageCapReachedError";
  }
}

export const TEXTING_REQUIRES_PAID_INVOICE_MESSAGE =
  "Texting starts after your first paid OpenVPM invoice. Everything else in your trial keeps working.";

function formatDate(value: Date, timeZone?: string | null): string {
  const options: Intl.DateTimeFormatOptions = {
    month: "long",
    day: "numeric",
    year: "numeric",
    timeZone: timeZone?.trim() || "UTC",
  };
  try {
    return value.toLocaleDateString("en-US", options);
  } catch {
    return value.toLocaleDateString("en-US", { ...options, timeZone: "UTC" });
  }
}

/** The message shown in the app and returned by the API at a trial cap. */
export function trialCapMessage(
  unit: UsageUnit,
  trialEndsAt: Date | null,
  timeZone?: string | null,
): string {
  const pricing = CLOUD_USAGE_PRICING[unit];
  if (pricing.trialCap <= 0) return TEXTING_REQUIRES_PAID_INVOICE_MESSAGE;
  const nouns = pricing.noun.other;
  const resume = trialEndsAt
    ? ` More ${nouns} are available when your paid plan starts on ${formatDate(trialEndsAt, timeZone)}.`
    : " More are available when your paid plan starts.";
  return `Your free trial includes ${pricing.trialCap.toLocaleString("en-US")} ${nouns}, and all of them have been used.${resume}`;
}

export interface UsageAvailability {
  allowed: boolean;
  unit: UsageUnit;
  /** Units counted so far in the trial (null outside a trial). */
  used: number | null;
  /** The trial cap (null outside a trial: no hard stop). */
  cap: number | null;
  message: string | null;
}

/**
 * Whether one more `unit` may be used right now. Only trials are capped: the
 * request that reaches the cap is allowed and the next one is refused. Two
 * requests racing at the cap can both pass; the cap is an abuse limit, not a
 * billing boundary, and a trial never bills overage.
 */
export async function readUsageAvailability(
  tx: Database,
  practiceId: string,
  unit: UsageUnit,
  options: { now?: Date; enforced?: boolean } = {},
): Promise<UsageAvailability> {
  const open = { allowed: true, unit, used: null, cap: null, message: null };
  if (!(options.enforced ?? billingEnforced())) return open;
  const now = options.now ?? new Date();
  const practice = await loadPracticeUsageState(tx, practiceId);
  if (!practice) return open;
  const allowance = unitAllowance(unit, practice, { at: now });
  if (!allowance?.trial) return open;
  const period = resolveUsagePeriod(practice, now);
  const used = await unitUsedInPeriod(tx, practiceId, unit, period);
  if (used < allowance.limit) {
    return { allowed: true, unit, used, cap: allowance.limit, message: null };
  }
  const [row] = await tx
    .select({ timezone: practices.timezone })
    .from(practices)
    .where(and(eq(practices.id, practiceId), isNull(practices.deletedAt)))
    .limit(1);
  const trialEndsAt = practice.trialEndsAt ? new Date(practice.trialEndsAt) : null;
  return {
    allowed: false,
    unit,
    used,
    cap: allowance.limit,
    message: trialCapMessage(unit, trialEndsAt, row?.timezone),
  };
}

/** Throw UsageCapReachedError when the trial cap for `unit` is used up. */
export async function assertUsageAvailable(
  tx: Database,
  practiceId: string,
  unit: UsageUnit,
  options: { now?: Date } = {},
): Promise<void> {
  const availability = await readUsageAvailability(tx, practiceId, unit, options);
  if (!availability.allowed) {
    throw new UsageCapReachedError(unit, availability.message!);
  }
}

export interface TextingAvailability {
  allowed: boolean;
  message: string | null;
}

/**
 * Pure: texting is available on the hosted service once the clinic has paid
 * an invoice (recorded from Stripe's signed webhook), while its subscription
 * is active (Stripe only marks a subscription active after a payment), or on
 * a custom contract.
 */
export function textingAvailabilityDecision(
  state: {
    tier: string | null;
    billingStatus: string | null;
    firstPaidInvoiceRecorded: boolean;
  },
  enforced: boolean = billingEnforced(),
): TextingAvailability {
  if (!enforced) return { allowed: true, message: null };
  if (
    state.tier === "enterprise" ||
    state.billingStatus === "active" ||
    state.firstPaidInvoiceRecorded
  ) {
    return { allowed: true, message: null };
  }
  return { allowed: false, message: TEXTING_REQUIRES_PAID_INVOICE_MESSAGE };
}

export async function readTextingAvailability(
  tx: Database,
  practiceId: string,
  options: { enforced?: boolean } = {},
): Promise<TextingAvailability> {
  const enforced = options.enforced ?? billingEnforced();
  if (!enforced) return { allowed: true, message: null };
  const [row] = await tx
    .select({
      tier: practices.subscriptionTier,
      billingStatus: practices.billingStatus,
      paidAt: practiceConversionMilestones.occurredAt,
    })
    .from(practices)
    .leftJoin(
      practiceConversionMilestones,
      and(
        eq(practiceConversionMilestones.practiceId, practices.id),
        eq(practiceConversionMilestones.milestone, "first_positive_payment"),
        eq(practiceConversionMilestones.evidenceSource, "stripe_webhook"),
      ),
    )
    .where(and(eq(practices.id, practiceId), isNull(practices.deletedAt)))
    .limit(1);
  if (!row) return { allowed: false, message: TEXTING_REQUIRES_PAID_INVOICE_MESSAGE };
  return textingAvailabilityDecision(
    {
      tier: row.tier,
      billingStatus: row.billingStatus,
      firstPaidInvoiceRecorded: Boolean(row.paidAt),
    },
    true,
  );
}
