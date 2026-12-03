import { z } from "zod";
import { db } from "@openpims/db/client";
import { withTenant } from "@/lib/tenant-db";
import { randomUUID } from "node:crypto";
import { and, eq, isNull, sql } from "drizzle-orm";
import { TRPCError } from "@trpc/server";
import {
  clients,
  emailSuppressions,
  practices,
  previewReservations,
  users,
} from "@openpims/db";
import type { Database } from "@openpims/db/client";
import {
  allottedPreviewState,
  PREVIEW_ENDED,
  previewBalance,
  PREVIEW_VERIFY_ADMIN,
  previewAllotmentsEnabled,
  previewLimitMessage,
  type PreviewBalance,
  type PreviewResource,
} from "./preview-allotments";

export const previewColumns = {
  previewEndsAt: practices.previewEndsAt,
  billingStatus: practices.billingStatus,
  trialEndsAt: practices.trialEndsAt,
  stripeSubscriptionId: practices.stripeSubscriptionId,
};

export async function readPreviewState(tx: Database, practiceId: string) {
  if (!previewAllotmentsEnabled()) return null;
  const [practice] = await tx
    .select(previewColumns)
    .from(practices)
    .where(and(eq(practices.id, practiceId), isNull(practices.deletedAt)))
    .limit(1);
  if (!practice)
    throw new TRPCError({ code: "NOT_FOUND", message: "Practice not found." });
  return allottedPreviewState(practice);
}

export async function remainingPreviewAllotments(
  tx: Database,
  practiceId: string,
): Promise<PreviewBalance> {
  const rows = await tx
    .select({
      resource: previewReservations.resource,
      used: sql<number>`sum(${previewReservations.quantity})::int`,
    })
    .from(previewReservations)
    .where(eq(previewReservations.practiceId, practiceId))
    .groupBy(previewReservations.resource);
  return previewBalance(rows);
}

/** Called inside a transaction. Serialize requests for the last unit, including retries. */
export async function reservePreview(
  tx: Database,
  practiceId: string,
  resource: PreviewResource,
  quantity = 1,
  sourceKey: string = randomUUID(),
) {
  if (!previewAllotmentsEnabled()) return false;
  await tx.execute(
    sql`select pg_advisory_xact_lock(hashtextextended(${"preview:" + practiceId + ":" + resource}, 0))`,
  );
  const state = await readPreviewState(tx, practiceId);
  if (!state) return false;
  if (state === "ended")
    throw new TRPCError({ code: "FORBIDDEN", message: PREVIEW_ENDED });
  if (!Number.isSafeInteger(quantity) || quantity < 1)
    throw new Error("Invalid preview quantity");
  const where = and(
    eq(previewReservations.practiceId, practiceId),
    eq(previewReservations.resource, resource),
  );
  const [prior] = await tx
    .select({ quantity: previewReservations.quantity })
    .from(previewReservations)
    .where(and(where, eq(previewReservations.sourceKey, sourceKey)))
    .limit(1);
  if (prior) {
    if (prior.quantity !== quantity)
      throw new TRPCError({
        code: "CONFLICT",
        message: "The retried request changed size.",
      });
    return true;
  }
  const remaining = await remainingPreviewAllotments(tx, practiceId);
  if (remaining[resource] < quantity)
    throw new TRPCError({
      code: "FORBIDDEN",
      message: previewLimitMessage(resource),
    });
  await tx
    .insert(previewReservations)
    .values({ practiceId, resource, sourceKey, quantity });
  return true;
}

export async function previewRegistrar(tx: Database, practiceId: string) {
  // Registration creates the practice and its first administrator in one Postgres
  // transaction. Both created_at defaults are that transaction's timestamp.
  const [admin] = await tx
    .select({
      id: users.id,
      createdAt: practices.createdAt,
      verified: users.emailVerifiedAt,
    })
    .from(users)
    .innerJoin(
      practices,
      and(
        eq(practices.id, practiceId),
        eq(users.createdAt, practices.createdAt),
      ),
    )
    .where(
      and(
        eq(users.practiceId, practiceId),
        eq(users.role, "admin"),
        isNull(users.deletedAt),
      ),
    )
    .limit(1);
  return admin;
}

export async function verifyPreviewRecipient(
  tx: Database,
  practiceId: string,
  email: string,
) {
  const admin = await previewRegistrar(tx, practiceId);
  if (!admin?.verified)
    throw new TRPCError({ code: "FORBIDDEN", message: PREVIEW_VERIFY_ADMIN });
  const address = email.trim().toLowerCase();
  if (!z.email().safeParse(address).success)
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "Choose one valid client email address.",
    });
  const [recipient] = await tx
    .select({ id: clients.id })
    .from(clients)
    .leftJoin(
      emailSuppressions,
      and(
        eq(emailSuppressions.practiceId, practiceId),
        eq(emailSuppressions.email, address),
        isNull(emailSuppressions.deletedAt),
      ),
    )
    .where(
      and(
        eq(clients.practiceId, practiceId),
        isNull(clients.deletedAt),
        isNull(emailSuppressions.id),
        sql`lower(trim(${clients.email})) = ${address}`,
      ),
    )
    .limit(1);
  if (!recipient)
    throw new TRPCError({
      code: "FORBIDDEN",
      message:
        "Choose an eligible email address from this clinic’s client records.",
    });
}

// Commit before contacting a provider. An ambiguous outcome or a later rollback
// must not release an allowance which may already have paid for external work.
// Calls that share a `sourceKey` share one AI action: a Scribe recording's
// transcription segments and its note draft count once, not once per segment.
export async function reservePreviewAi(practiceId: string, sourceKey?: string) {
  await withTenant(db, practiceId, (tx) =>
    reservePreview(tx, practiceId, "ai", 1, sourceKey),
  );
}
