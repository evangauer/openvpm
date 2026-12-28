import { createHash } from "node:crypto";
import { and, eq, isNotNull, sql } from "drizzle-orm";
import { z } from "zod";
import { communityCheckins as checkins } from "@openpims/db";
import type { Database } from "@openpims/db/client";
import { billingEnforced } from "@/lib/billing/plans";
import { envFlagEnabled } from "@/lib/env-bool";
import { withSystem } from "@/lib/tenant-db";
import { countryCodes } from "./countries";
import { activities, type Activity } from "./options";

export function communityEnabled() {
  return billingEnforced() && !envFlagEnabled("NEXT_PUBLIC_DEMO_MODE");
}

const code = z.uuidv4().toLowerCase();
export const checkinRequest = z.discriminatedUnion("action", [
  z.strictObject({
    action: z.literal("submit"),
    code,
    country: z.string().refine((value) => countryCodes.has(value)),
    activity: z.enum(Object.keys(activities) as Activity[]),
    mapConsent: z.boolean().default(false),
  }),
  z.strictObject({ action: z.literal("withdraw"), code }),
]);

export async function saveCheckin(
  database: Database,
  input: z.infer<typeof checkinRequest>,
) {
  const receiptHash = createHash("sha256").update(input.code).digest("hex");
  return withSystem(database, async (tx) => {
    const byReceipt = eq(checkins.receiptHash, receiptHash);
    if (input.action === "withdraw") {
      const removed = await tx
        .update(checkins)
        .set({ country: null, activity: null, mapConsent: false })
        .where(byReceipt)
        .returning({ hash: checkins.receiptHash });
      return removed.length > 0;
    }

    const { country, activity, mapConsent } = input;
    // An identical retry is safe. A different answer or withdrawn receipt
    // must never change consent, even if the original request arrives late.
    const inserted = await tx
      .insert(checkins)
      .values({ receiptHash, country, activity, mapConsent })
      .onConflictDoNothing()
      .returning({ hash: checkins.receiptHash });
    if (inserted.length) return true;
    const existing = await tx
      .select({ hash: checkins.receiptHash })
      .from(checkins)
      .where(
        and(
          byReceipt,
          eq(checkins.country, country),
          eq(checkins.activity, activity),
          eq(checkins.mapConsent, mapConsent),
        ),
      );
    return existing.length > 0;
  });
}

// Only aggregate counts cross the platform-admin boundary. No receipt or row IDs.
export function loadCommunityCheckins(database: Database) {
  const countActivity = (value: Activity) =>
    sql<number>`count(*) filter (where ${checkins.activity} = ${value})::int`;
  return withSystem(database, (tx) =>
    tx
      .select({
        country: sql<string>`${checkins.country}`,
        exploring: countActivity("exploring"),
        building: countActivity("building"),
        piloting: countActivity("piloting"),
        running: countActivity("running"),
        mapPermissions: sql<number>`count(*) filter (where ${checkins.mapConsent})::int`,
      })
      .from(checkins)
      .where(isNotNull(checkins.country))
      .groupBy(checkins.country)
      .orderBy(checkins.country),
  );
}
