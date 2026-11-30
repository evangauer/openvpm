import { and, eq, isNull } from "drizzle-orm";
import { practices, users, type UsageUnit } from "@openpims/db";
import { db as rootDb } from "@openpims/db/client";
import { withSystem } from "@/lib/tenant-db";
import { sendLifecycleEmail } from "@/lib/email-lifecycle";
import {
  sendUsageWarningEmail,
  type UsageWarningEmailContent,
} from "@/lib/email";
import { billingContactEmail } from "./contact";
import { CLOUD_USAGE_PRICING } from "./plans";
import type { UsageWarningLevel } from "./allowance";

/**
 * 80% and 100% warnings for a usage allowance (paid) or trial cap. Each
 * clinic admin gets one email per unit, usage period and threshold; the
 * in-app banner shows the same state from the usage summary.
 */

/** Pure: the highest threshold this event crossed, or 0. */
export function usageWarningCrossed(
  usedBefore: number,
  usedAfter: number,
  limit: number | null,
): UsageWarningLevel {
  if (limit === null || limit <= 0) return 0;
  if (usedBefore < limit && usedAfter >= limit) return 100;
  const eighty = Math.ceil(limit * 0.8);
  if (usedBefore < eighty && usedAfter >= eighty) return 80;
  return 0;
}

function formatDate(value: Date, timeZone?: string | null): string {
  const options: Intl.DateTimeFormatOptions = {
    month: "long",
    day: "numeric",
    timeZone: timeZone?.trim() || "UTC",
  };
  try {
    return value.toLocaleDateString("en-US", options);
  } catch {
    return value.toLocaleDateString("en-US", { ...options, timeZone: "UTC" });
  }
}

/** Pure: the wording of a warning email. */
export function usageWarningContent(input: {
  practiceName: string;
  unit: UsageUnit;
  level: 80 | 100;
  used: number;
  limit: number;
  trial: boolean;
  periodEnd: Date;
  timeZone?: string | null;
}): UsageWarningEmailContent {
  const pricing = CLOUD_USAGE_PRICING[input.unit];
  const nouns = pricing.noun.other;
  const limit = input.limit.toLocaleString("en-US");
  const used = input.used.toLocaleString("en-US");
  const date = formatDate(input.periodEnd, input.timeZone);
  const price = `$${pricing.overagePriceUsd.toFixed(2)}`;
  if (input.trial) {
    return input.level === 100
      ? {
          subject: `${input.practiceName} has used all the ${nouns} in its free trial`,
          paragraphs: [
            `${input.practiceName} has used all ${limit} ${nouns} included in your free trial.`,
            `More ${nouns} are available when your paid plan starts on ${date}. Everything else in your trial keeps working.`,
          ],
        }
      : {
          subject: `${input.practiceName} has used 80% of the ${nouns} in its free trial`,
          paragraphs: [
            `${input.practiceName} has used ${used} of the ${limit} ${nouns} included in your free trial.`,
            `When they are used up, ${nouns} pause until your paid plan starts on ${date}.`,
          ],
        };
  }
  return input.level === 100
    ? {
        subject: `${input.practiceName} has used all its included ${nouns} this period`,
        paragraphs: [
          `${input.practiceName} has used all ${limit} ${nouns} included in the current period, which runs until ${date}.`,
          `Nothing stops working. Each additional ${pricing.noun.one} is ${price}, added to your next invoice.`,
        ],
      }
    : {
        subject: `${input.practiceName} has used 80% of its included ${nouns}`,
        paragraphs: [
          `${input.practiceName} has used ${used} of the ${limit} ${nouns} included in the current period, which runs until ${date}.`,
          `Above the allowance, each ${pricing.noun.one} is ${price}, added to your next invoice. Nothing stops working.`,
        ],
      };
}

/**
 * Email every active clinic admin about a crossed threshold. Never throws:
 * a failed warning email must not affect the usage it reports.
 */
export async function sendUsageWarnings(input: {
  practiceId: string;
  unit: UsageUnit;
  level: 80 | 100;
  used: number;
  limit: number;
  trial: boolean;
  period: { start: Date; end: Date };
}): Promise<void> {
  try {
    const { practice, admins } = await withSystem(rootDb, async (tx) => {
      const [practice] = await tx
        .select({ name: practices.name, timezone: practices.timezone })
        .from(practices)
        .where(and(eq(practices.id, input.practiceId), isNull(practices.deletedAt)))
        .limit(1);
      const admins = await tx
        .select({ id: users.id, email: users.email })
        .from(users)
        .where(
          and(
            eq(users.practiceId, input.practiceId),
            eq(users.role, "admin"),
            isNull(users.deletedAt),
          ),
        );
      return { practice, admins };
    });
    if (!practice) return;
    const content = usageWarningContent({
      practiceName: practice.name,
      unit: input.unit,
      level: input.level,
      used: input.used,
      limit: input.limit,
      trial: input.trial,
      periodEnd: input.period.end,
      timeZone: practice.timezone,
    });
    const period = input.period.start.toISOString();
    for (const admin of admins) {
      const to = billingContactEmail(admin.email);
      if (!to) continue;
      const dedupeKey = `usage-warning:${input.practiceId}:${input.unit}:${period}:${input.level}:${admin.id}`;
      await sendLifecycleEmail({
        practiceId: input.practiceId,
        to,
        emailType: "usage_warning",
        dedupeKey,
        category: "transactional",
        send: () => sendUsageWarningEmail({ to, content, idempotencyKey: dedupeKey }),
      });
    }
  } catch (error) {
    console.error("[usage] warning email failed", input.unit, error);
  }
}

/** Pure: the in-app banner line for a unit at 80% or 100%. */
export function usageBannerMessage(input: {
  unit: UsageUnit;
  level: 80 | 100;
  used: number;
  limit: number;
  trial: boolean;
  periodEnd: Date;
  timeZone?: string | null;
}): string {
  const pricing = CLOUD_USAGE_PRICING[input.unit];
  const nouns = pricing.noun.other;
  const limit = input.limit.toLocaleString("en-US");
  const used = input.used.toLocaleString("en-US");
  const date = formatDate(input.periodEnd, input.timeZone);
  if (input.trial) {
    return input.level === 100
      ? `All ${limit} ${nouns} in your free trial are used. More are available when your paid plan starts on ${date}.`
      : `You have used ${used} of the ${limit} ${nouns} in your free trial.`;
  }
  return input.level === 100
    ? `All ${limit} included ${nouns} are used for this period. Additional ones are $${pricing.overagePriceUsd.toFixed(2)} each until ${date}.`
    : `You have used ${used} of the ${limit} ${nouns} included this period, which runs until ${date}.`;
}

