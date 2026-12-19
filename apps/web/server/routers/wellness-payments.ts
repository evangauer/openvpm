import { rateLimit } from "@/lib/rate-limit";
import { TRPCError } from "@trpc/server";
import { z } from "zod";
import { and, eq, inArray, isNull, ne, desc, sql } from "drizzle-orm";
import {
  createRouter,
  portalProcedure,
  protectedProcedure,
  requireRole,
} from "../trpc";
import {
  wellnessCollections,
  wellnessPaymentAuthorizations,
  wellnessEnrollments,
  wellnessPlans,
} from "@openpims/db";
import {
  enrollmentTerms,
  startWellnessSetup,
  revokeWellnessSetup,
  reconcileWellnessSetup,
  wellnessPaymentsEnabled,
} from "@/lib/wellness/authorizations";
const paymentPortalProcedure = portalProcedure.use(
  async ({ ctx, next, type }) => {
    const result = await rateLimit({
      key: `wellness-payments:${type}:${ctx.portalSessionId}`,
      limit: type === "mutation" ? 10 : 120,
      windowMs: 60_000,
    });
    if (!result.success)
      throw new TRPCError({
        code: "TOO_MANY_REQUESTS",
        message: "Please wait before trying again.",
      });
    return next();
  },
);
const enrollmentInput = z.object({ enrollmentId: z.string().uuid() });
export const wellnessPaymentsRouter = createRouter({
  list: paymentPortalProcedure.query(async ({ ctx }) => {
    const { practiceId, id: clientId } = ctx.portalClient;
    const rows = await ctx.db
      .select({
        id: wellnessEnrollments.id,
        name: wellnessPlans.name,
        nextBillingDate: wellnessEnrollments.nextBillingDate,
      })
      .from(wellnessEnrollments)
      .innerJoin(
        wellnessPlans,
        and(
          eq(wellnessPlans.id, wellnessEnrollments.planId),
          eq(wellnessPlans.practiceId, practiceId),
        ),
      )
      .where(
        and(
          eq(wellnessEnrollments.practiceId, practiceId),
          eq(wellnessEnrollments.clientId, clientId),
          eq(wellnessEnrollments.status, "active"),
          isNull(wellnessEnrollments.deletedAt),
        ),
      )
      .limit(100);
    const authorizations = await ctx.db
      .select({
        id: wellnessPaymentAuthorizations.id,
        enrollmentId: wellnessPaymentAuthorizations.enrollmentId,
        state: wellnessPaymentAuthorizations.state,
      })
      .from(wellnessPaymentAuthorizations)
      .where(
        and(
          eq(wellnessPaymentAuthorizations.practiceId, practiceId),
          eq(wellnessPaymentAuthorizations.clientId, clientId),
          ne(wellnessPaymentAuthorizations.state, "revoked"),
        ),
      );
    const collections = await ctx.db
      .select({
        id: wellnessCollections.id,
        invoiceId: wellnessCollections.invoiceId,
        enrollmentId: wellnessCollections.enrollmentId,
        state: wellnessCollections.state,
      })
      .from(wellnessCollections)
      .where(
        and(
          eq(wellnessCollections.practiceId, practiceId),
          eq(wellnessCollections.clientId, clientId),
        ),
      )
      .orderBy(
        sql`case when ${wellnessCollections.state} in ('succeeded', 'cancelled') then 1 else 0 end`,
        desc(wellnessCollections.createdAt),
      )
      .limit(100);
    return {
      enabled: wellnessPaymentsEnabled(),
      enrollments: rows,
      authorizations,
      collections,
    };
  }),
  terms: paymentPortalProcedure
    .input(enrollmentInput)
    .query(async ({ ctx, input }) => {
      const t = await enrollmentTerms(
        ctx.db,
        ctx.portalClient.practiceId,
        ctx.portalClient.id,
        input.enrollmentId,
      );
      return { consent: t.consent };
    }),
  setup: paymentPortalProcedure
    .input(
      enrollmentInput.extend({
        consent: z.string().min(1).max(2000),
        accepted: z.literal(true),
      }),
    )
    .mutation(({ ctx, input }) =>
      startWellnessSetup(ctx.db, {
        ...input,
        practiceId: ctx.portalClient.practiceId,
        clientId: ctx.portalClient.id,
      }),
    ),
  disable: paymentPortalProcedure
    .input(enrollmentInput)
    .mutation(({ ctx, input }) =>
      revokeWellnessSetup(
        ctx.db,
        ctx.portalClient.practiceId,
        input.enrollmentId,
        ctx.portalClient.id,
      ),
    ),
  checkSetup: paymentPortalProcedure
    .input(enrollmentInput)
    .mutation(async ({ ctx, input }) => {
      const [auth] = await ctx.db
        .select()
        .from(wellnessPaymentAuthorizations)
        .where(
          and(
            eq(
              wellnessPaymentAuthorizations.practiceId,
              ctx.portalClient.practiceId,
            ),
            eq(wellnessPaymentAuthorizations.clientId, ctx.portalClient.id),
            eq(wellnessPaymentAuthorizations.enrollmentId, input.enrollmentId),
            eq(wellnessPaymentAuthorizations.state, "pending"),
          ),
        );
      if (auth) await reconcileWellnessSetup(ctx.db, auth.accountId, auth.id);
    }),
  // Recovery uses existing hosted invoice Checkout ONLY after the old intent
  // is authoritatively canceled. No browser redirect can settle an invoice.
  recover: paymentPortalProcedure
    .input(z.object({ collectionId: z.string().uuid() }))
    .mutation(async ({ ctx, input }) => {
      await ctx.db
        .update(wellnessCollections)
        .set({ state: "cancel_requested", nextAttemptAt: new Date() })
        .where(
          and(
            eq(wellnessCollections.id, input.collectionId),
            eq(wellnessCollections.practiceId, ctx.portalClient.practiceId),
            eq(wellnessCollections.clientId, ctx.portalClient.id),
            inArray(wellnessCollections.state, [
              "failed",
              "authentication_required",
            ]),
          ),
        );
    }),
  staffList: protectedProcedure
    .input(z.object({ clientId: z.string().uuid() }))
    .query(async ({ ctx, input }) => ({
      authorizations: await ctx.db
        .select({
          enrollmentId: wellnessPaymentAuthorizations.enrollmentId,
          state: wellnessPaymentAuthorizations.state,
        })
        .from(wellnessPaymentAuthorizations)
        .where(
          and(
            eq(wellnessPaymentAuthorizations.practiceId, ctx.practiceId),
            eq(wellnessPaymentAuthorizations.clientId, input.clientId),
            ne(wellnessPaymentAuthorizations.state, "revoked"),
          ),
        ),
      collections: await ctx.db
        .select({
          id: wellnessCollections.id,
          invoiceId: wellnessCollections.invoiceId,
          state: wellnessCollections.state,
        })
        .from(wellnessCollections)
        .where(
          and(
            eq(wellnessCollections.practiceId, ctx.practiceId),
            eq(wellnessCollections.clientId, input.clientId),
          ),
        )
        .orderBy(
          sql`case when ${wellnessCollections.state} in ('succeeded', 'cancelled') then 1 else 0 end`,
          desc(wellnessCollections.createdAt),
        )
        .limit(100),
    })),
  staffDisable: protectedProcedure
    .use(requireRole("admin", "front_desk"))
    .input(enrollmentInput)
    .mutation(({ ctx, input }) =>
      revokeWellnessSetup(ctx.db, ctx.practiceId, input.enrollmentId),
    ),
});
