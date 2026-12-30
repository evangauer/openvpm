import { allottedPreviewState, PREVIEW_ENDED, PREVIEW_TRIAL_ONLY } from "@/lib/billing/preview-allotments";
import { initTRPC, TRPCError } from "@trpc/server";
import type { Session } from "next-auth";
import { getServerSession } from "next-auth";
import superjson from "superjson";
import { ZodError } from "zod";
import { and, eq, isNull, sql } from "drizzle-orm";
import { authOptions } from "@/lib/auth";
import { nextAuthSecretRejected } from "@/lib/auth-secret";
import { recordAuditLog } from "@/lib/audit";
import { runWithoutWaiting } from "@/lib/after-response";
import { db } from "@openpims/db/client";
import type { Database } from "@openpims/db/client";
import { isDatabaseError, refusedByConstraint } from "@openpims/db/query-errors";
import { withTenant, withSystem } from "@/lib/tenant-db";
import { lockPracticeForExternalSideEffects } from "@/lib/recovery-hold";
import { assertHostedRlsRoleOnce } from "@/lib/rls-assertion";
import {
  clientIpFromRequest,
  proxyWithoutTrustedHops,
  resolveClientIp,
  trustedProxyNotForwarding,
} from "@/lib/request-ip";
import { knownDeviceCookieFromHeader } from "@/lib/known-device";
import { sessionVersionIsCurrent } from "@/lib/session-version";
import {
  externallyVisibleRequestOrigin,
  isOwnOrigin,
} from "@/lib/request-origin";
import { isPlatformAdmin } from "@/lib/platform-admin";
import { noteAuthenticatedActivity } from "@/lib/activity/user-activity";
import { scheduleTelemetryCheck } from "@/lib/telemetry/send";
import { practices, users } from "@openpims/db";
import {
  billingEnforced,
  hasHostedFullAccess,
  isEntitled,
  effectiveTier,
  type Feature,
} from "@/lib/billing/plans";
import { readHostedAiAccess } from "@/lib/billing/ai-access";
import {
  hasPreviewAccess,
  isPreviewPractice,
  PREVIEW_OUTBOUND_BLOCK_MESSAGE,
} from "@/lib/billing/preview";
import {
  portalSessionTokenFromCookie,
  resolvePortalSession,
  type PortalSessionClient,
} from "@/lib/portal/session";

type UserRole =
  | "admin"
  | "veterinarian"
  | "technician"
  | "front_desk"
  | "viewer";

export interface AppSession extends Session {
  user: {
    id: string;
    email: string;
    name: string;
    role: UserRole;
    practiceId: string;
    sessionVersion?: number;
    recoveryHold?: boolean;
    emailVerifiedAt?: Date | string | null;
    practiceCreatedAt?: Date | string | null;
    /** Started in a preview and has no card-backed trial yet. */
    practiceInPreview?: boolean;
  };
}

export type TRPCContext = {
  db: Database;
  session: AppSession | null;
  ip?: string | null;
  portalSessionToken?: string | null;
  /**
   * Client address only when the deployment can verify it (Vercel or
   * OPENVPM_TRUSTED_PROXY_HOPS); `ip` may be a claimed, forgeable value.
   */
  verifiedIp?: string | null;
  /** Raw signed known-device cookie, if the request carries one. */
  knownDeviceCookie?: string | null;
  requestOrigin?: string | null;
  requestUrlOrigin?: string | null;
  /**
   * The request came through a reverse proxy, but OPENVPM_TRUSTED_PROXY_HOPS
   * is unset so client addresses can't be verified. Shown to admins.
   */
  untrustedProxy?: boolean;
  /**
   * OPENVPM_TRUSTED_PROXY_HOPS is set, but the proxy chain reported a missing
   * or non-public client address, so the proxy likely isn't forwarding
   * client addresses. Shown to admins.
   */
  proxyNotForwarding?: { address: string | null } | null;
  /** Pre-resolved only by portalProcedure (or explicitly injected test callers). */
  portalClient?: PortalSessionClient;
  portalSessionId?: string;
  /**
   * Queue a mutation side effect that must begin only after the procedure's
   * outer RLS transaction commits. The callback receives the root pool, not
   * the transaction handle; it must establish its own tenant/system scope for
   * every database operation. Effects run before the tRPC result is returned.
   * What fails in one stays between us and the log, unless it is a TRPCError:
   * the caller then gets that one, though everything else is saved.
   */
  postCommitEffect?: (effect: (rootDb: Database) => Promise<void>) => void;
};

type PostCommitEffect = (rootDb: Database) => Promise<void>;

async function runPostCommitEffects(
  rootDb: Database,
  effects: PostCommitEffect[],
  path: string,
): Promise<void> {
  let forTheCaller: TRPCError | undefined;
  for (const effect of effects) {
    try {
      await effect(rootDb);
    } catch (error) {
      // Do not log the thrown value: effects may handle auth links or contact
      // data. The route path is sufficient for a PHI-free operational signal.
      console.error(`[trpc post-commit] effect failed for ${path}`);
      if (error instanceof TRPCError) forTheCaller ??= error;
    }
  }
  if (forTheCaller) throw forTheCaller;
}

function clientIp(req?: Request): string | null {
  if (!req) return null;
  const ip = clientIpFromRequest(req);
  return ip === "unknown" ? null : ip;
}

async function activeSessionOrNull(
  database: Database,
  session: AppSession | null,
): Promise<AppSession | null> {
  if (!session?.user?.id || !session.user.practiceId) {
    return null;
  }

  const [activeUser] = await withTenant(
    database,
    session.user.practiceId,
    (tx) =>
      tx
        .select({
          id: users.id,
          role: users.role,
          sessionVersion: users.sessionVersion,
          emailVerifiedAt: users.emailVerifiedAt,
          practiceCreatedAt: practices.createdAt,
          recoveryHold: practices.recoveryHold,
          billingStatus: practices.billingStatus,
          trialEndsAt: practices.trialEndsAt,
          stripeSubscriptionId: practices.stripeSubscriptionId,
          previewEndsAt: practices.previewEndsAt,
        })
        .from(users)
        .innerJoin(
          practices,
          and(eq(practices.id, users.practiceId), isNull(practices.deletedAt)),
        )
        .where(
          and(
            eq(users.id, session.user.id),
            eq(users.practiceId, session.user.practiceId),
            isNull(users.deletedAt),
          ),
        )
        .limit(1),
  );

  // A password reset, role change, or deactivation bumps the version and
  // revokes every session issued before it.
  if (
    !activeUser ||
    !sessionVersionIsCurrent(
      session.user.sessionVersion,
      activeUser.sessionVersion,
    )
  ) {
    return null;
  }

  // The JWT role is a sign-in snapshot. Authorization (requireRole, the
  // viewer write block) must see the role as it is now.
  return {
    ...session,
    user: {
      ...session.user,
      role: activeUser.role,
      emailVerifiedAt: activeUser.emailVerifiedAt,
      practiceCreatedAt: activeUser.practiceCreatedAt,
      recoveryHold: activeUser.recoveryHold,
      practiceInPreview: billingEnforced() && isPreviewPractice(activeUser),
    },
  };
}

export async function createTRPCContext(opts?: {
  req?: Request;
}): Promise<TRPCContext> {
  await assertHostedRlsRoleOnce();
  const rawSession = nextAuthSecretRejected()
    ? null
    : ((await getServerSession(authOptions)) as AppSession | null);
  const session = await activeSessionOrNull(db, rawSession);
  if (session) {
    // Both run after the response and are throttled in memory, so they never
    // add a database round trip to the request itself.
    noteAuthenticatedActivity(db, {
      userId: session.user.id,
      practiceId: session.user.practiceId,
    });
    scheduleTelemetryCheck(db);
  }
  return {
    db,
    session,
    ip: clientIp(opts?.req),
    portalSessionToken: portalSessionTokenFromCookie(
      opts?.req?.headers.get("cookie"),
    ),
    verifiedIp: opts?.req ? resolveClientIp(opts.req).ip : null,
    knownDeviceCookie: knownDeviceCookieFromHeader(
      opts?.req?.headers.get("cookie"),
    ),
    requestOrigin: opts?.req?.headers.get("origin") ?? null,
    requestUrlOrigin: opts?.req
      ? externallyVisibleRequestOrigin(opts.req)
      : null,
    untrustedProxy: opts?.req ? proxyWithoutTrustedHops(opts.req) : false,
    proxyNotForwarding: opts?.req ? trustedProxyNotForwarding(opts.req) : null,
  };
}

/**
 * tRPC answers with the text of any error, also of one nobody expected. When
 * the database refused something, that text is about our tables, not something
 * the reader can act on. It stays in the log.
 */
function publicErrorMessage(error: TRPCError): string {
  const unexpected =
    error.code === "INTERNAL_SERVER_ERROR" &&
    error.message === error.cause?.message;
  return unexpected && isDatabaseError(error.cause)
    ? "Something went wrong. Please try again."
    : error.message;
}

type ProcedureMeta = {
  platformAdminRead?: boolean;
  soapAudit?: boolean;
  /**
   * Keep what a failed call wrote. For calls that already reached a provider
   * or a client when they fail, and write that down so a retry can go on.
   */
  keepWritesOnFailure?: boolean;
};

const t = initTRPC.context<TRPCContext>().meta<ProcedureMeta>().create({
  transformer: superjson,
  errorFormatter({ shape, error }) {
    return {
      ...shape,
      message: publicErrorMessage(error),
      data: {
        ...shape.data,
        zodError:
          error.cause instanceof ZodError ? error.cause.flatten() : null,
      },
    };
  },
});

export const createRouter = t.router;

/**
 * Unmetered features a preview clinic can try in-app. AI has a separate
 * provider gate and a shared per-practice preview allowance.
 */
const PREVIEW_FEATURES: ReadonlySet<Feature> = new Set<Feature>([
  "advancedReporting",
  "multiLocation",
]);

const PREVIEW_BLOCKED_MUTATION_PREFIXES: readonly string[] = [
  "messaging.",
  "apiKeys.",
  "webhooks.",
  "billing.createPaymentAccountOnboarding",
  "billing.refreshPaymentAccount",
  "billing.openPaymentAccountDashboard",
  "billing.createCardPaymentCheckout",
];

const HOSTED_READ_ONLY_MUTATION_ALLOWLIST = new Set([
  "auth.resendVerification",
  "settings.requestAccountDeletion",
  "settings.setMarketingEmailPreference",
  // Saving a setup cursor/dismissal must remain possible before checkout.
  // This procedure cannot change clinic records or start provider work.
  "settings.setJourneyProgress",
  // Taking access away must always be possible. What someone who left kept
  // goes on reading the clinic's records while the clinic itself is read-only.
  "settings.deactivateUser",
  "settings.endFormerStaffAccess",
  "appointments.rotateCalendarFeed",
  "apiKeys.revoke",
  "webhooks.delete",
  "subscription.createCheckout",
  "subscription.openBillingPortal",
  // Platform-operator tooling must keep working even when the operator's own
  // practice trial has lapsed; the procedure itself gates on the
  // PLATFORM_ADMIN_EMAILS allowlist.
  "admin.extendTrial",
  "admin.saveClinicPilot",
  "admin.submitMessagingBrand",
  "admin.submitMessagingCampaign",
  "admin.assignMessagingNumbers",
  "admin.inspectMessagingProfile",
  "admin.setMessagingProfileEnabled",
  "admin.attachMessagingProviderIds",
  "admin.clearStaleMessagingSubmissionLock",
  "admin.reconcileMessagingRegistration",
  "admin.reconcileSmsSendAttempt",
  "admin.resendSmsSendAttempt",
  "admin.reconcileSmsDeliveryEvent",
]);

function practiceNotFound(): TRPCError {
  return new TRPCError({ code: "NOT_FOUND", message: "Practice not found" });
}

function postgresErrorDetails(error: unknown): {
  code?: unknown;
  constraintName?: unknown;
  message?: unknown;
} {
  const visited = new Set<object>();
  let current = error;

  for (let depth = 0; depth < 6; depth += 1) {
    if (typeof current !== "object" || current === null) return {};
    if (visited.has(current)) return {};
    visited.add(current);

    const candidate = current as {
      code?: unknown;
      constraint_name?: unknown;
      message?: unknown;
      cause?: unknown;
    };
    if (
      typeof candidate.code === "string" &&
      /^[0-9A-Z]{5}$/.test(candidate.code)
    ) {
      return {
        code: candidate.code,
        constraintName: candidate.constraint_name,
        message: candidate.message,
      };
    }
    current = candidate.cause;
  }

  return {};
}

function patientMergeDatabaseError(error: unknown): TRPCError | null {
  const { code, constraintName, message } = postgresErrorDetails(error);

  if (code === "40001") {
    return new TRPCError({
      code: "CONFLICT",
      message:
        "Patient records changed during the merge. Refresh both charts and retry.",
    });
  }

  if (
    code === "23505" &&
    (constraintName === "patient_merge_events_operation_uq" ||
      constraintName === "patient_merge_events_source_uq")
  ) {
    return new TRPCError({
      code: "CONFLICT",
      message:
        "This patient merge conflicts with another completed operation. Refresh both charts before continuing.",
    });
  }

  if (
    code === "23514" &&
    ((typeof constraintName === "string" &&
      constraintName.startsWith("patient_merge_events_")) ||
      message ===
        "A canonical patient with incoming merge history cannot be retired." ||
      message ===
        "A patient already recorded as a merge alias cannot be a merge target.")
  ) {
    return new TRPCError({
      code: "PRECONDITION_FAILED",
      message:
        "The patient merge no longer satisfies the identity safety checks. Refresh both charts before continuing.",
    });
  }

  if (
    code === "23503" &&
    message ===
      "Patient merge source and target must belong to the recorded client."
  ) {
    return new TRPCError({
      code: "PRECONDITION_FAILED",
      message:
        "The patient merge no longer satisfies the identity safety checks. Refresh both charts before continuing.",
    });
  }

  return null;
}

/**
 * tRPC hands a failed call back as a value, so the transaction around it would
 * commit whatever ran before the error: half a save, reported as failed.
 * Throwing the error undoes it.
 */
function undoFailedCall(
  result: { ok: true } | { ok: false; error: TRPCError },
  meta: ProcedureMeta | undefined,
): void {
  if (!result.ok && !meta?.keepWritesOnFailure) throw result.error;
}

/**
 * Waits until the whole call has arrived. Its sender may be slow or go quiet
 * halfway, and must not hold a database connection meanwhile. Input that can't
 * be read is reported later, by the procedure that needs it.
 */
async function waitForWholeCall(
  getRawInput: () => Promise<unknown>,
): Promise<void> {
  await getRawInput().catch(() => undefined);
}

/**
 * Public / pre-auth endpoints (registration, the token-based client portal).
 * They have no tenant session and do their own scoping (tokens, email, rate
 * limits), so they run in a system DB context that bypasses tenant RLS.
 */
export const publicProcedure = t.procedure.use(
  async ({ ctx, next, type, path, getRawInput, meta }) => {
    await waitForWholeCall(getRawInput);
    const effects: PostCommitEffect[] = [];
    const result = await withSystem(ctx.db, async (tx) => {
      const called = await next({
        ctx: {
          ...ctx,
          db: tx,
          postCommitEffect: (effect: PostCommitEffect) => {
            if (type !== "mutation") {
              throw new Error("Post-commit effects are mutation-only.");
            }
            effects.push(effect);
          },
        },
      });
      undoFailedCall(called, meta);
      return called;
    });
    if (result.ok) {
      await runPostCommitEffects(ctx.db, effects, path);
    }
    return result;
  },
);

/**
 * Requires a revocable portal browser session. The opaque cookie is resolved
 * inside the system-scoped transaction, then every router query still applies
 * explicit practice/client predicates as defense in depth.
 */
export const portalProcedure = publicProcedure.use(
  async ({ ctx, next, type }) => {
    const portalSession =
      ctx.portalClient && ctx.portalSessionId
        ? { client: ctx.portalClient, sessionId: ctx.portalSessionId }
        : await resolvePortalSession(ctx.db, ctx.portalSessionToken);
    if (!portalSession) {
      throw new TRPCError({
        code: "UNAUTHORIZED",
        message: "Portal session expired",
      });
    }
    if (
      type === "mutation" &&
      ctx.requestOrigin &&
      ctx.requestUrlOrigin &&
      !isOwnOrigin(ctx.requestOrigin, ctx.requestUrlOrigin)
    ) {
      throw new TRPCError({ code: "FORBIDDEN", message: "Invalid request origin" });
    }
    // Use the session's practice inside publicProcedure's transaction. The
    // shared lock orders every portal mutation against a recovery hold.
    if (
      type === "mutation" &&
      !(await lockPracticeForExternalSideEffects(ctx.db, portalSession.client.practiceId))
    ) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: "Changes are temporarily paused. Please contact the clinic.",
      });
    }
    return next({
      ctx: {
        ...ctx,
        portalClient: portalSession.client as PortalSessionClient,
        portalSessionId: portalSession.sessionId,
      },
    });
  },
);

/** Requires an authenticated session */
export const protectedProcedure = t.procedure.use(
  async ({ ctx, next, type, path, getRawInput, meta }) => {
    if (!ctx.session?.user) {
      throw new TRPCError({ code: "UNAUTHORIZED" });
    }
    // Global read-only guard: viewers can run any query but no mutation. This
    // makes the role enforceable everywhere without touching each router.
    if (type === "mutation" && ctx.session.user.role === "viewer") {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: "Your account has read-only (viewer) access.",
      });
    }
    if (type === "mutation" && ctx.session.user.recoveryHold === true) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message:
          "This clinic is in protected data review mode. Changes remain paused until the recovery hold is released through the audited recovery process.",
      });
    }
    const user = ctx.session.user;
    // Operator reads establish their own explicit system scopes. Holding an
    // otherwise unused tenant transaction here can exhaust a bounded pool
    // before those reads acquire a connection. Metadata is server-owned;
    // neither metadata alone nor an operator's ordinary tenant queries opt out.
    if (
      type === "query" &&
      meta?.platformAdminRead === true &&
      isPlatformAdmin(user)
    ) {
      return next({
        ctx: {
          session: ctx.session,
          user,
          practiceId: user.practiceId,
          ip: ctx.ip,
          db: ctx.db,
          postCommitEffect: (_effect: PostCommitEffect) => {
            throw new Error("Post-commit effects are mutation-only.");
          },
        },
      });
    }
    await waitForWholeCall(getRawInput);
    // Run the whole request in a tenant DB context so Postgres RLS scopes every
    // query to this practice (defense-in-depth behind the app-layer filters).
    const effects: PostCommitEffect[] = [];
    const result = await withTenant(
      ctx.db,
      user.practiceId,
      async (tx) => {
        // Hosted read-only guard: block mutations unless the practice has an
        // active trial or subscription. This MUST run inside withTenant (via tx),
        // not on the raw connection — under the least-privilege production role
        // RLS only returns the practices row when app.current_practice_id is set,
        // so a context-less lookup returns zero rows and would wrongly read-only
        // every tenant (the owner role used in dev bypasses RLS and hid this).
        if (
          type === "mutation" &&
          billingEnforced() &&
          !HOSTED_READ_ONLY_MUTATION_ALLOWLIST.has(path)
        ) {
          const [practice] = await tx
            .select({
              tier: practices.subscriptionTier,
              billingStatus: practices.billingStatus,
              trialEndsAt: practices.trialEndsAt,
              stripeSubscriptionId: practices.stripeSubscriptionId,
              previewEndsAt: practices.previewEndsAt,
            })
            .from(practices)
            .where(
              and(
                eq(practices.id, user.practiceId),
                isNull(practices.deletedAt),
              ),
            )
            .limit(1);
          if (!practice) {
            throw practiceNotFound();
          }
          const fullAccess = hasHostedFullAccess(
            practice.tier,
            practice.billingStatus,
            practice.trialEndsAt,
          );
          // A preview clinic may set up its workspace in-app. Surfaces that
          // reach outside the clinic or buy provider resources wait for the
          // card-backed trial; email, SMS, and AI also keep their own checks.
          if (!fullAccess && hasPreviewAccess(practice)) {
            if (PREVIEW_BLOCKED_MUTATION_PREFIXES.some((p) => path.startsWith(p))) {
              throw new TRPCError({
                code: "FORBIDDEN",
                message: allottedPreviewState(practice) ? PREVIEW_TRIAL_ONLY : PREVIEW_OUTBOUND_BLOCK_MESSAGE,
              });
            }
          } else if (!fullAccess) {
            throw new TRPCError({
              code: "FORBIDDEN",
              message: allottedPreviewState(practice) === "ended" ? PREVIEW_ENDED :
                "OpenVPM Cloud is read-only until your trial or subscription is active. You can still manage billing and export your data.",
            });
          }
        }

        const result = await next({
          ctx: {
            session: ctx.session,
            user,
            practiceId: user.practiceId,
            ip: ctx.ip,
            db: tx,
            postCommitEffect: (effect: PostCommitEffect) => {
              if (type !== "mutation") {
                throw new Error("Post-commit effects are mutation-only.");
              }
              effects.push(effect);
            },
          },
        });

        // Also exposes the PostgreSQL cause to the error mappers below.
        undoFailedCall(result, meta);

        if (type === "mutation" && result.ok) {
          // Surface deferred clinical invariants while this transaction can
          // still return a truthful procedure error. Only the generic audit
          // runs after withTenant confirms the commit succeeded.
          await tx.execute(sql`set constraints all immediate`);
        }

        return result;
      },
      path === "patients.merge"
        ? { isolationLevel: "serializable" }
        : undefined,
    ).catch((error: unknown) => {
      if (path === "patients.merge") {
        const mapped = patientMergeDatabaseError(error);
        if (mapped) throw mapped;
      }
      if (
        type === "mutation" &&
        refusedByConstraint(error, "soap_notes_appointment_invariant")
      ) {
        throw new TRPCError({
          code: "CONFLICT",
          message:
            "Clinical documentation changed in another session. Refresh and retry.",
        });
      }
      throw error;
    });
    // SOAP procedures, chart notes and recovered offline drafts write a
    // required, content-free audit in the same transaction.
    // Scribe calls carry a visit transcript or recording and write their own
    // content-free entry.
    // Audit other successful mutations after the tenant transaction committed.
    // Runs in its own system-context tx and never blocks or fails the request.
    if (
      type === "mutation" &&
      result.ok &&
      !meta?.soapAudit &&
      !["patientNotes.create", "offline.saveSoapDraft", "offlineField.prepare", "offlineField.sync", "scribe.draftFromTranscript", "scribe.transcribeSegment", "scribe.transcribeVisitSegment", "scribe.draftVisitNote"].includes(path) &&
      !path.startsWith("labReports.")
    ) {
      const rawInput = await getRawInput().catch(() => undefined);
      runWithoutWaiting("audit", () =>
        withSystem(db, (sysTx) =>
          recordAuditLog(sysTx, {
            practiceId: user.practiceId,
            userId: user.id,
            ip: ctx.ip,
            path,
            rawInput,
            resultData: (result as { data?: unknown }).data,
          }),
        ),
      );
    }
    if (result.ok) {
      await runPostCommitEffects(ctx.db, effects, path);
    }
    return result;
  },
);

/**
 * Requires the practice's plan to include a premium feature.
 *
 * No-op on self-host: when HOSTED_BILLING_ENABLED is unset, billingEnforced()
 * is false and this allows everything (and skips the DB lookup entirely), so
 * the OSS edition is never gated. Only the managed hosted service enforces it.
 */
export function requireFeature(feature: Feature) {
  return t.middleware(async ({ ctx, next }) => {
    if (!ctx.session?.user) {
      throw new TRPCError({ code: "UNAUTHORIZED" });
    }
    if (billingEnforced()) {
      if (feature === "agent") {
        const access = await readHostedAiAccess(
          ctx.db,
          ctx.session.user.practiceId,
          { enforced: true },
        );
        if (!access) {
          throw practiceNotFound();
        }
        if (!access.allowed) {
          throw new TRPCError({
            code: "FORBIDDEN",
            message: access.message ?? "OpenVPM AI is not available.",
          });
        }
        return next({
          ctx: {
            session: ctx.session,
            user: ctx.session.user,
            practiceId: ctx.session.user.practiceId,
          },
        });
      }

      const [practice] = await ctx.db
        .select({
          tier: practices.subscriptionTier,
          billingStatus: practices.billingStatus,
          trialEndsAt: practices.trialEndsAt,
          stripeSubscriptionId: practices.stripeSubscriptionId,
          previewEndsAt: practices.previewEndsAt,
        })
        .from(practices)
        .where(
          and(
            eq(practices.id, ctx.session.user.practiceId),
            isNull(practices.deletedAt),
          ),
        )
        .limit(1);
      if (!practice) {
        throw practiceNotFound();
      }
      const tier = effectiveTier(
        practice.tier,
        practice.billingStatus,
        practice.trialEndsAt,
      );
      const previewFeature =
        PREVIEW_FEATURES.has(feature) && hasPreviewAccess(practice);
      if (!previewFeature && !isEntitled(tier, feature, true)) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: `Your plan doesn't include this feature. Upgrade to unlock it.`,
        });
      }
    }
    return next({
      ctx: {
        session: ctx.session,
        user: ctx.session.user,
        practiceId: ctx.session.user.practiceId,
      },
    });
  });
}

/** Requires specific roles */
export function requireRole(...roles: UserRole[]) {
  return t.middleware(async ({ ctx, next }) => {
    if (!ctx.session?.user) {
      throw new TRPCError({ code: "UNAUTHORIZED" });
    }
    if (!roles.includes(ctx.session.user.role)) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: `Requires one of: ${roles.join(", ")}`,
      });
    }
    return next({
      ctx: {
        session: ctx.session,
        user: ctx.session.user,
        practiceId: ctx.session.user.practiceId,
      },
    });
  });
}
