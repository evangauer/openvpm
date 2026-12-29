import { reservePreviewAi } from "@/lib/billing/preview-reservations";
import { APICallError, RetryError } from "ai";
import { and, eq, isNull } from "drizzle-orm";
import { TRPCError } from "@trpc/server";
import { auditLog, practices } from "@openpims/db";
import type { Database } from "@openpims/db/client";
import type { UsageUnit } from "@openpims/db";
import { readHostedAiAccess } from "@/lib/billing/ai-access";
import { readUsageAvailability } from "@/lib/billing/usage-limits";
import { billingEnforced } from "@/lib/billing/plans";
import { rateLimit, refundRateLimit } from "@/lib/rate-limit";
import {
  lockPracticeForExternalSideEffects,
  RECOVERY_HOLD_BLOCK_MESSAGE,
} from "@/lib/recovery-hold";
import {
  scribePracticeEnabled,
  scribeRolloutEnabled,
} from "@/lib/scribe/availability";

/**
 * Checks and audit shared by the Scribe router and the phone recording route,
 * so a recording from either device passes the same gates.
 */

export type ScribeContext = {
  db: Database;
  practiceId: string;
  user: { id: string };
  /** Runs after the request's transaction commits (e.g. Stripe delivery). */
  postCommitEffect?: (effect: (rootDb: Database) => Promise<void>) => void;
};

export function activePracticeWhere(practiceId: string) {
  return and(eq(practices.id, practiceId), isNull(practices.deletedAt));
}

export function practiceNotFound(): TRPCError {
  return new TRPCError({ code: "NOT_FOUND", message: "Practice not found" });
}

/**
 * On OpenVPM Cloud, Scribe reaches clinics in stages: only the clinics listed
 * in SCRIBE_PRACTICE_IDS (comma-separated practice ids, or `*` for every
 * clinic) can see or use it. An empty list means no clinic. Self-hosted
 * installations do not enforce hosted billing and skip the list.
 */
export function scribeClinicAllowed(practiceId: string): boolean {
  if (!billingEnforced()) return true;
  const allowed = (process.env.SCRIBE_PRACTICE_IDS ?? "")
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean);
  return allowed.includes("*") || allowed.includes(practiceId);
}

export function scribeNotAvailable(): TRPCError {
  return new TRPCError({
    code: "PRECONDITION_FAILED",
    message: "Scribe is not available.",
  });
}

/**
 * Notes drafted from one recording or visit in a day. They are included with
 * the recorded minutes, so without an end one short recording could be used
 * for drafts all day.
 */
export const SCRIBE_INCLUDED_DRAFTS_PER_DAY = 20;

/**
 * The provider refused, or could not be reached. An answer cut off by our own
 * time limit is not this: the provider did that work, and is paid for it.
 */
function providerRefused(error: unknown): boolean {
  const cause = RetryError.isInstance(error) ? error.lastError : error;
  // Without a status, there was no connection.
  if (APICallError.isInstance(cause)) return (cause.statusCode ?? 503) >= 400;
  // Signing in to Google comes first and has errors of its own, with the
  // status of its answer or the name of the network problem.
  const { response, code } = (cause ?? {}) as {
    response?: { status?: unknown };
    code?: unknown;
  };
  return typeof response?.status === "number" || typeof code === "string";
}

/** One browser recording and the note drafted from it share one preview AI action. */
export function scribeRecordingPreviewKey(recordingKey: string): string {
  return `scribe:recording:${recordingKey}`;
}

/**
 * Everything that must hold before a transcript or recording leaves for the AI
 * provider, in the order the in-chart AI draft uses: the Scribe gates, the
 * per-person rate limit, the recovery hold, then hosted AI access re-read
 * under the practice lock. Call `failed` with the error if the call then fails:
 * an included draft the provider refused doesn't count.
 */
export async function assertMayCallProvider(
  ctx: ScribeContext,
  limit: {
    name: string;
    perMinute: number;
    message: string;
    /** The usage this call spends, checked against a trial's hard cap. */
    unit?: UsageUnit;
    /** The recording or visit whose included drafts this call is one of. */
    includedDraftOf?: string;
    /**
     * In a preview, calls with the same key spend one AI action together, so
     * one visit's recording and its draft count once.
     */
    previewKey?: string;
  },
) {
  if (!scribeRolloutEnabled() || !scribeClinicAllowed(ctx.practiceId)) {
    throw scribeNotAvailable();
  }

  const [practice] = await ctx.db
    .select({ settings: practices.settings })
    .from(practices)
    .where(activePracticeWhere(ctx.practiceId))
    .limit(1);
  if (!practice) throw practiceNotFound();
  if (!scribePracticeEnabled(practice.settings)) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: "Scribe is not turned on for this clinic.",
    });
  }

  const allowance = await rateLimit({
    key: `${limit.name}:${ctx.practiceId}:actor:${ctx.user.id}`,
    limit: limit.perMinute,
    windowMs: 60_000,
  });
  if (!allowance.success) {
    throw new TRPCError({ code: "TOO_MANY_REQUESTS", message: limit.message });
  }
  let failed = async (_error: unknown): Promise<void> => {};
  if (limit.includedDraftOf) {
    const key = `scribe-included-draft:${ctx.practiceId}:${limit.includedDraftOf}`;
    const included = await rateLimit({
      key,
      limit: SCRIBE_INCLUDED_DRAFTS_PER_DAY,
      windowMs: 24 * 60 * 60 * 1000,
    });
    if (!included.success) {
      throw new TRPCError({
        code: "TOO_MANY_REQUESTS",
        message:
          "This recording has been drafted many times today. Edit the last draft, or try again tomorrow.",
      });
    }
    failed = async (error) => {
      if (!providerRefused(error)) return;
      await refundRateLimit(key, included.resetAt).catch(() => undefined);
    };
  }

  if (!(await lockPracticeForExternalSideEffects(ctx.db, ctx.practiceId))) {
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: RECOVERY_HOLD_BLOCK_MESSAGE,
    });
  }

  const aiAccess = await readHostedAiAccess(ctx.db, ctx.practiceId);
  if (!aiAccess) throw practiceNotFound();
  if (!aiAccess.allowed) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: aiAccess.message ?? "OpenVPM AI is not available.",
    });
  }

  if (limit.unit) {
    const availability = await readUsageAvailability(
      ctx.db,
      ctx.practiceId,
      limit.unit,
    );
    if (!availability.allowed) {
      throw new TRPCError({ code: "FORBIDDEN", message: availability.message! });
    }
  }
  if (aiAccess.reason === "preview") {
    await reservePreviewAi(ctx.practiceId, limit.previewKey);
  }
  return { failed };
}

/**
 * Who used Scribe and when, with sizes only: never the transcript, the audio,
 * or the note. Best effort, like the generic audit it replaces for these paths.
 */
export async function recordScribeAudit(
  ctx: ScribeContext,
  action: "drafted" | "recorded",
  changes: Record<string, number>,
  /** The visit, when Scribe ran inside one. */
  appointmentId?: string | null,
) {
  try {
    await ctx.db.insert(auditLog).values({
      practiceId: ctx.practiceId,
      userId: ctx.user.id,
      action,
      entityType: "scribe_note",
      entityId: appointmentId ?? null,
      changes,
    });
  } catch (error) {
    console.error(
      "[scribe] failed to record audit entry:",
      error instanceof Error ? error.name : "unknown",
    );
  }
}
