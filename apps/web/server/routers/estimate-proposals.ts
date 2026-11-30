import { z } from "zod";
import { and, desc, eq, isNotNull, isNull, sql } from "drizzle-orm";
import { TRPCError } from "@trpc/server";
import {
  clients,
  invoices,
  estimateProposalRevisions,
  estimateProposalDecisions,
} from "@openpims/db";
import {
  createRouter,
  protectedProcedure,
  portalProcedure,
  requireRole,
} from "../trpc";
import {
  appendProposalRevision,
  assertCurrentProposal,
  assertEstimateMutable,
  assertProposalNotExpired,
  assertProposalWriteAccess,
  currentProposal,
  lockProposal,
  proposalConflict,
  proposalDecision,
  proposalNotFound,
  proposalSource,
  type ProposalDb,
} from "@/lib/billing/estimate-proposals";
import { rateLimit } from "@/lib/rate-limit";
import { portalRateLimitKey } from "@/lib/portal/tokens";

const manager = protectedProcedure.use(requireRole("admin", "front_desk"));
const target = z.object({
  invoiceId: z.string().guid(),
  revisionId: z.string().guid(),
  expectedHash: z.string().regex(/^[a-f0-9]{64}$/),
});
const decisionInput = target.extend({
  operationId: z.string().guid(),
  decision: z.enum(["accepted", "declined"]),
  reviewed: z.literal(true),
});
async function ownerIdentity(
  db: ProposalDb,
  identity: { id: string; practiceId: string },
  sessionId: string,
) {
  const limit = await rateLimit({
    key: portalRateLimitKey("portal-proposal", sessionId),
    limit: 60,
    windowMs: 60_000,
  });
  if (!limit.success)
    throw new TRPCError({
      code: "TOO_MANY_REQUESTS",
      message: "Please wait a moment before trying again.",
    });
  const [client] = await db
    .select()
    .from(clients)
    .where(
      and(
        eq(clients.id, identity.id),
        eq(clients.practiceId, identity.practiceId),
        isNull(clients.deletedAt),
      ),
    )
    .limit(1);
  if (!client) throw proposalNotFound();
  return client;
}
const publicDecision = (
  d: typeof estimateProposalDecisions.$inferSelect | null,
) =>
  d
    ? {
        id: d.id,
        decision: d.decision,
        source: d.source,
        ownerName: d.ownerName,
        decidedAt: d.decidedAt,
        recordedAt: d.recordedAt,
        recorderName: d.recorderName,
        channel: d.channel,
      }
    : null;
async function decide(
  db: ProposalDb,
  args: z.infer<typeof decisionInput> & {
    practiceId: string;
    clientId?: string;
    ownerName: string;
    source: "owner_portal" | "staff_recorded";
    recordedBy?: string;
    recorderName?: string;
    channel: string;
    portalSessionId?: string;
    decidedAt?: Date;
    note?: string;
  },
) {
  await assertProposalWriteAccess(db, args.practiceId);
  const invoice = await lockProposal(db, args.practiceId, args.invoiceId);
  if (args.clientId && invoice.clientId !== args.clientId)
    throw proposalNotFound();
  const [replay] = await db
    .select()
    .from(estimateProposalDecisions)
    .where(
      and(
        eq(estimateProposalDecisions.practiceId, args.practiceId),
        eq(estimateProposalDecisions.operationId, args.operationId),
      ),
    )
    .limit(1);
  if (replay) {
    if (
      replay.invoiceId !== args.invoiceId ||
      replay.revisionId !== args.revisionId ||
      replay.contentHash !== args.expectedHash ||
      replay.decision !== args.decision ||
      replay.source !== args.source ||
      replay.ownerName !== args.ownerName ||
      replay.recordedBy !== (args.recordedBy ?? null) ||
      replay.channel !== args.channel ||
      replay.note !== (args.note ?? null) ||
      (args.decidedAt &&
        replay.decidedAt.getTime() !== args.decidedAt.getTime())
    )
      throw proposalConflict(
        "This decision operation already refers to a different response.",
      );
    return replay;
  }
  await assertEstimateMutable(db, invoice);
  const { revision } = await assertCurrentProposal(
    db,
    args.practiceId,
    args.invoiceId,
    args.revisionId,
    args.expectedHash,
  );
  if (!revision.publishedAt)
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message:
        "Review and publish this exact version before recording an owner response.",
    });
  assertProposalNotExpired(revision.snapshot);
  if (await proposalDecision(db, args.practiceId, revision.id))
    throw proposalConflict(
      "This version already has a response. Save a new version to request another decision.",
    );
  if (
    args.decidedAt &&
    (args.decidedAt > new Date() || args.decidedAt < revision.createdAt)
  )
    throw new TRPCError({
      code: "BAD_REQUEST",
      message:
        "Decision time must be after this version was saved and cannot be in the future.",
    });
  const [saved] = await db
    .insert(estimateProposalDecisions)
    .values({
      practiceId: args.practiceId,
      invoiceId: invoice.id,
      revisionId: revision.id,
      contentHash: revision.contentHash,
      clientId: invoice.clientId,
      decision: args.decision,
      source: args.source,
      ownerName: args.ownerName,
      decidedAt: args.decidedAt ?? sql`clock_timestamp()`,
      recordedAt: sql`clock_timestamp()`,
      recordedBy: args.recordedBy ?? null,
      recorderName: args.recorderName ?? null,
      channel: args.channel,
      portalSessionId: args.portalSessionId ?? null,
      note: args.note ?? null,
      operationId: args.operationId,
    })
    .returning();
  return saved!;
}
export const estimateProposalsRouter = createRouter({
  get: protectedProcedure
    .input(z.object({ invoiceId: z.string().guid() }))
    .query(async ({ ctx, input }) => {
      const source = await proposalSource(
        ctx.db,
        ctx.practiceId,
        input.invoiceId,
      );
      const history = await ctx.db
        .select()
        .from(estimateProposalRevisions)
        .where(
          and(
            eq(estimateProposalRevisions.practiceId, ctx.practiceId),
            eq(estimateProposalRevisions.invoiceId, input.invoiceId),
          ),
        )
        .orderBy(desc(estimateProposalRevisions.version))
        .limit(100);
      const decisions = await ctx.db
        .select()
        .from(estimateProposalDecisions)
        .where(
          and(
            eq(estimateProposalDecisions.practiceId, ctx.practiceId),
            eq(estimateProposalDecisions.invoiceId, input.invoiceId),
          ),
        )
        .orderBy(desc(estimateProposalDecisions.recordedAt))
        .limit(100);
      return {
        invoice: source.invoice,
        current: history[0] ?? null,
        history,
        decisions,
      };
    }),
  prepare: manager
    .input(
      z.object({
        invoiceId: z.string().guid(),
        expectedUpdatedAt: z.date(),
        operationId: z.string().guid(),
      }),
    )
    .mutation(async ({ ctx, input }) =>
      ctx.db.transaction(async (tx) => {
        await assertProposalWriteAccess(tx, ctx.practiceId, false);
        const invoice = await lockProposal(tx, ctx.practiceId, input.invoiceId);
        await assertEstimateMutable(tx, invoice);
        if (invoice.updatedAt.getTime() !== input.expectedUpdatedAt.getTime())
          throw proposalConflict();
        const existing = await currentProposal(tx, ctx.practiceId, invoice.id);
        if (existing) return existing;
        // Legacy saved totals are preserved without guessing their historical tax rate.
        return appendProposalRevision(tx, {
          practiceId: ctx.practiceId,
          invoiceId: invoice.id,
          user: ctx.user,
          operationId: input.operationId,
        });
      }),
    ),
  publish: manager
    .input(target.extend({ reviewed: z.literal(true) }))
    .mutation(async ({ ctx, input }) =>
      ctx.db.transaction(async (tx) => {
        await assertProposalWriteAccess(tx, ctx.practiceId);
        const invoice = await lockProposal(tx, ctx.practiceId, input.invoiceId);
        await assertEstimateMutable(tx, invoice);
        const { revision } = await assertCurrentProposal(
          tx,
          ctx.practiceId,
          input.invoiceId,
          input.revisionId,
          input.expectedHash,
        );
        if (!revision.snapshot.items.length)
          throw new TRPCError({
            code: "PRECONDITION_FAILED",
            message: "Add at least one line before sharing a proposal.",
          });
        assertProposalNotExpired(revision.snapshot);
        if (revision.publishedAt) return revision;
        const [published] = await tx
          .update(estimateProposalRevisions)
          .set({
            publishedAt: sql`clock_timestamp()`,
            publishedBy: ctx.user.id,
          })
          .where(
            and(
              eq(estimateProposalRevisions.id, revision.id),
              eq(estimateProposalRevisions.practiceId, ctx.practiceId),
              isNull(estimateProposalRevisions.publishedAt),
            ),
          )
          .returning();
        return published!;
      }),
    ),
  recordDecision: manager
    .input(
      decisionInput.extend({
        ownerName: z.string().trim().min(1).max(600),
        channel: z.enum(["in_person", "phone", "email", "portal"]),
        decidedAt: z.date(),
        note: z.string().trim().max(2000).optional(),
      }),
    )
    .mutation(async ({ ctx, input }) =>
      ctx.db.transaction((tx) =>
        decide(tx, {
          ...input,
          practiceId: ctx.practiceId,
          source: "staff_recorded",
          recordedBy: ctx.user.id,
          recorderName: ctx.user.name ?? "Clinic staff",
        }),
      ),
    ),
  ownerList: portalProcedure
    .input(
      z
        .object({ offset: z.number().int().min(0).max(100000).default(0) })
        .optional(),
    )
    .query(async ({ ctx, input }) => {
      const client = await ownerIdentity(
        ctx.db,
        ctx.portalClient,
        ctx.portalSessionId,
      );
      return ctx.db
        .select({
          id: estimateProposalRevisions.id,
          invoiceId: estimateProposalRevisions.invoiceId,
          version: estimateProposalRevisions.version,
          publishedAt: estimateProposalRevisions.publishedAt,
          snapshot: estimateProposalRevisions.snapshot,
          converted: sql<boolean>`not ${invoices.isEstimate}`,
          void: sql<boolean>`${invoices.status}='void'`,
        })
        .from(estimateProposalRevisions)
        .innerJoin(
          invoices,
          and(
            eq(invoices.id, estimateProposalRevisions.invoiceId),
            eq(invoices.practiceId, client.practiceId),
            eq(invoices.clientId, client.id),
            isNull(invoices.deletedAt),
          ),
        )
        .where(
          and(
            eq(estimateProposalRevisions.practiceId, client.practiceId),
            eq(estimateProposalRevisions.clientId, client.id),
            isNotNull(estimateProposalRevisions.publishedAt),
            sql`not exists (select 1 from estimate_proposal_revisions newer where newer.practice_id=${client.practiceId} and newer.invoice_id=${estimateProposalRevisions.invoiceId} and newer.version>${estimateProposalRevisions.version} and newer.published_at is not null)`,
            sql`(${invoices.patientId} is null or exists(select 1 from patients p where p.id=${invoices.patientId} and p.practice_id=${client.practiceId} and p.client_id=${client.id} and p.deleted_at is null))`,
          ),
        )
        .orderBy(
          desc(estimateProposalRevisions.publishedAt),
          desc(estimateProposalRevisions.id),
        )
        .limit(51)
        .offset(input?.offset ?? 0);
    }),
  ownerDetail: portalProcedure
    .input(z.object({ revisionId: z.string().guid() }))
    .query(async ({ ctx, input }) => {
      const client = await ownerIdentity(
        ctx.db,
        ctx.portalClient,
        ctx.portalSessionId,
      );
      const [revision] = await ctx.db
        .select()
        .from(estimateProposalRevisions)
        .where(
          and(
            eq(estimateProposalRevisions.id, input.revisionId),
            eq(estimateProposalRevisions.practiceId, client.practiceId),
            eq(estimateProposalRevisions.clientId, client.id),
            isNotNull(estimateProposalRevisions.publishedAt),
          ),
        )
        .limit(1);
      if (!revision) throw proposalNotFound();
      const source = await proposalSource(
        ctx.db,
        client.practiceId,
        revision.invoiceId,
      );
      if (source.invoice.clientId !== client.id) throw proposalNotFound();
      const latest = await currentProposal(
          ctx.db,
          client.practiceId,
          revision.invoiceId,
        ),
        decision = await proposalDecision(
          ctx.db,
          client.practiceId,
          revision.id,
        );
      let reason: string | null = null;
      try {
        await assertEstimateMutable(ctx.db, source.invoice);
        await assertCurrentProposal(
          ctx.db,
          client.practiceId,
          revision.invoiceId,
          revision.id,
          revision.contentHash,
        );
        assertProposalNotExpired(revision.snapshot);
        if (decision)
          reason = "Your response to this version has been recorded.";
      } catch (error) {
        reason =
          error instanceof TRPCError
            ? error.message
            : "This version is unavailable for a response.";
      }
      return {
        id: revision.id,
        invoiceId: revision.invoiceId,
        version: revision.version,
        snapshot: revision.snapshot,
        contentHash: revision.contentHash,
        publishedAt: revision.publishedAt,
        createdAt: revision.createdAt,
        decision: publicDecision(decision),
        isCurrent: latest?.id === revision.id,
        converted: source.invoice.acceptedEstimateRevisionId === revision.id,
        decisionUnavailableReason: reason,
      };
    }),
  ownerDecide: portalProcedure
    .input(decisionInput)
    .mutation(async ({ ctx, input }) => {
      const client = await ownerIdentity(
        ctx.db,
        ctx.portalClient,
        ctx.portalSessionId,
      );
      return ctx.db.transaction(async (tx) =>
        publicDecision(
          await decide(tx, {
            ...input,
            practiceId: client.practiceId,
            clientId: client.id,
            ownerName: `${client.firstName} ${client.lastName}`.trim(),
            source: "owner_portal",
            channel: "portal",
            portalSessionId: ctx.portalSessionId,
          }),
        ),
      );
    }),
});
