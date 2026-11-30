import { z } from "zod";
import { and, desc, eq, isNull, sql } from "drizzle-orm";
import { TRPCError } from "@trpc/server";
import {
  appointments,
  clients,
  files,
  ownerDocumentShares,
  patients,
  visitCloseouts,
} from "@openpims/db";
import { createRouter, protectedProcedure, requireRole } from "../trpc";
import {
  fileShareHash,
  getAftercareSource,
  lastOwnerShare,
  shareNotFound,
} from "@/lib/owner-documents/service";

const clinician = protectedProcedure.use(requireRole("admin", "veterinarian"));
const targetInput = z.object({
  patientId: z.string().guid(),
  appointmentId: z.string().guid().optional(),
});
const hashInput = z.string().regex(/^[0-9a-f]{64}$/);
export const ownerDocumentsRouter = createRouter({
  identity: protectedProcedure
    .input(z.object({ patientId: z.string().guid() }))
    .query(async ({ ctx, input }) => {
      const [row] = await ctx.db
        .select({
          clientId: clients.id,
          patientName: patients.name,
          species: patients.species,
          first: clients.firstName,
          last: clients.lastName,
        })
        .from(patients)
        .innerJoin(
          clients,
          and(
            eq(clients.id, patients.clientId),
            eq(clients.practiceId, ctx.practiceId),
            isNull(clients.deletedAt),
          ),
        )
        .where(
          and(
            eq(patients.id, input.patientId),
            eq(patients.practiceId, ctx.practiceId),
            isNull(patients.deletedAt),
          ),
        )
        .limit(1);
      if (!row) throw shareNotFound();
      return {
        clientId: row.clientId,
        patientName: row.patientName,
        species: row.species,
        clientName: [row.first, row.last].filter(Boolean).join(" "),
      };
    }),
  list: protectedProcedure.input(targetInput).query(async ({ ctx, input }) =>
    ctx.db
      .select()
      .from(ownerDocumentShares)
      .where(
        and(
          eq(ownerDocumentShares.practiceId, ctx.practiceId),
          eq(ownerDocumentShares.patientId, input.patientId),
          input.appointmentId
            ? eq(ownerDocumentShares.appointmentId, input.appointmentId)
            : undefined,
        ),
      )
      .orderBy(desc(ownerDocumentShares.publishedAt))
      .limit(100),
  ),
  previewAftercare: clinician
    .input(z.object({ appointmentId: z.string().guid() }))
    .query(({ ctx, input }) =>
      getAftercareSource(ctx.db, ctx.practiceId, input.appointmentId),
    ),
  publishAftercare: clinician
    .input(
      z.object({
        appointmentId: z.string().guid(),
        expectedPatientId: z.string().guid(),
        expectedClientId: z.string().guid(),
        expectedHash: hashInput,
        operationId: z.string().guid(),
        reviewed: z.literal(true),
      }),
    )
    .mutation(async ({ ctx, input }) =>
      ctx.db.transaction(async (tx) => {
        const initial = await getAftercareSource(
          tx,
          ctx.practiceId,
          input.appointmentId,
        );
        if (
          initial.patientId !== input.expectedPatientId ||
          initial.clientId !== input.expectedClientId
        )
          throw new TRPCError({
            code: "CONFLICT",
            message:
              "The patient or owner changed. Review the current identity before sharing.",
          });
        await tx
          .select({ id: patients.id })
          .from(patients)
          .where(
            and(
              eq(patients.id, initial.patientId),
              eq(patients.practiceId, ctx.practiceId),
            ),
          )
          .for("share");
        await tx
          .select({ id: appointments.id })
          .from(appointments)
          .where(
            and(
              eq(appointments.id, input.appointmentId),
              eq(appointments.practiceId, ctx.practiceId),
            ),
          )
          .for("update");
        await tx
          .select({ id: visitCloseouts.id })
          .from(visitCloseouts)
          .where(
            and(
              eq(visitCloseouts.id, initial.closeoutId),
              eq(visitCloseouts.practiceId, ctx.practiceId),
            ),
          )
          .for("update");
        const [priorOperation] = await tx
          .select()
          .from(ownerDocumentShares)
          .where(
            and(
              eq(ownerDocumentShares.practiceId, ctx.practiceId),
              eq(ownerDocumentShares.operationId, input.operationId),
            ),
          )
          .limit(1);
        if (priorOperation) {
          if (
            priorOperation.kind !== "aftercare" ||
            priorOperation.appointmentId !== input.appointmentId ||
            priorOperation.contentHash !== input.expectedHash
          )
            throw new TRPCError({
              code: "CONFLICT",
              message:
                "This sharing operation already refers to a different reviewed version.",
            });
          return priorOperation;
        }
        const source = await getAftercareSource(
          tx,
          ctx.practiceId,
          input.appointmentId,
        );
        if (
          source.contentHash !== input.expectedHash ||
          source.patientId !== input.expectedPatientId ||
          source.clientId !== input.expectedClientId
        )
          throw new TRPCError({
            code: "CONFLICT",
            message:
              "The finalized handoff or patient details changed. Review the current version before sharing.",
          });
        const previous = await lastOwnerShare(tx, ctx.practiceId, {
          kind: "aftercare",
          closeoutId: source.closeoutId,
        });
        const [saved] = await tx
          .insert(ownerDocumentShares)
          .values({
            practiceId: ctx.practiceId,
            clientId: source.clientId,
            patientId: source.patientId,
            appointmentId: input.appointmentId,
            closeoutId: source.closeoutId,
            kind: "aftercare",
            title: `Aftercare for ${source.snapshot.patientName}`.slice(0, 255),
            version: (previous?.version ?? 0) + 1,
            operationId: input.operationId,
            previousShareId: previous?.id ?? null,
            sourceFinalizedAt: source.sourceFinalizedAt,
            snapshot: source.snapshot,
            contentHash: source.contentHash,
            publishedAt: sql`clock_timestamp()`,
            publishedBy: ctx.user.id,
            publisherName: ctx.user.name,
          })
          .returning();
        return saved!;
      }),
    ),
  publishFile: clinician
    .input(
      z.object({
        patientId: z.string().guid(),
        fileId: z.string().guid(),
        expectedClientId: z.string().guid(),
        title: z.string().trim().min(1).max(255),
        expectedChecksum: hashInput,
        expectedVersionId: z.string().max(255).nullable(),
        operationId: z.string().guid(),
        reviewed: z.literal(true),
      }),
    )
    .mutation(async ({ ctx, input }) =>
      ctx.db.transaction(async (tx) => {
        const [patient] = await tx
          .select()
          .from(patients)
          .where(
            and(
              eq(patients.id, input.patientId),
              eq(patients.practiceId, ctx.practiceId),
              isNull(patients.deletedAt),
            ),
          )
          .for("share");
        if (!patient) throw shareNotFound();
        if (patient.clientId !== input.expectedClientId)
          throw new TRPCError({
            code: "CONFLICT",
            message:
              "The patient’s owner changed. Refresh and review the document for the current owner before sharing.",
          });
        const [file] = await tx
          .select()
          .from(files)
          .where(
            and(
              eq(files.id, input.fileId),
              eq(files.practiceId, ctx.practiceId),
              eq(files.patientId, input.patientId),
              isNull(files.deletedAt),
            ),
          )
          .for("update");
        const [priorOperation] = await tx
          .select()
          .from(ownerDocumentShares)
          .where(
            and(
              eq(ownerDocumentShares.practiceId, ctx.practiceId),
              eq(ownerDocumentShares.operationId, input.operationId),
            ),
          )
          .limit(1);
        if (priorOperation) {
          if (
            priorOperation.kind !== "document" ||
            priorOperation.fileId !== input.fileId ||
            priorOperation.patientId !== patient.id ||
            priorOperation.clientId !== input.expectedClientId ||
            priorOperation.title !== input.title ||
            priorOperation.fileChecksum !== input.expectedChecksum ||
            priorOperation.fileVersionId !== input.expectedVersionId
          )
            throw new TRPCError({
              code: "CONFLICT",
              message:
                "This sharing operation was already used for a different document.",
            });
          return priorOperation;
        }
        if (
          !file ||
          !["documents", "lab-results"].includes(file.category ?? "") ||
          file.storageStatus !== "available" ||
          !file.checksumSha256 ||
          !file.fileSizeBytes ||
          !file.mimeType
        )
          throw new TRPCError({
            code: "PRECONDITION_FAILED",
            message:
              "Choose a verified patient document or lab file before sharing.",
          });
        if (
          file.checksumSha256 !== input.expectedChecksum ||
          file.objectVersionId !== input.expectedVersionId
        )
          throw new TRPCError({
            code: "CONFLICT",
            message:
              "The document changed. Review its current contents before sharing.",
          });
        const contentHash = fileShareHash(file, input.title);
        const previous = await lastOwnerShare(tx, ctx.practiceId, {
          kind: "document",
          fileId: file.id,
        });
        const [saved] = await tx
          .insert(ownerDocumentShares)
          .values({
            practiceId: ctx.practiceId,
            clientId: patient.clientId,
            patientId: patient.id,
            appointmentId: file.appointmentId,
            fileId: file.id,
            kind: "document",
            title: input.title,
            version: (previous?.version ?? 0) + 1,
            operationId: input.operationId,
            previousShareId: previous?.id ?? null,
            contentHash,
            fileKey: file.fileKey,
            fileName: file.fileName,
            mimeType: file.mimeType,
            fileChecksum: file.checksumSha256,
            fileSizeBytes: file.fileSizeBytes,
            fileVersionId: file.objectVersionId,
            publishedAt: sql`clock_timestamp()`,
            publishedBy: ctx.user.id,
            publisherName: ctx.user.name,
          })
          .returning();
        return saved!;
      }),
    ),
  revoke: clinician
    .input(
      z.object({
        id: z.string().guid(),
        reason: z.string().trim().min(5).max(2000),
      }),
    )
    .mutation(async ({ ctx, input }) =>
      ctx.db.transaction(async (tx) => {
        const [share] = await tx
          .select()
          .from(ownerDocumentShares)
          .where(
            and(
              eq(ownerDocumentShares.id, input.id),
              eq(ownerDocumentShares.practiceId, ctx.practiceId),
            ),
          )
          .for("update");
        if (!share) throw shareNotFound();
        if (share.revokedAt) {
          if (share.revokeReason !== input.reason)
            throw new TRPCError({
              code: "CONFLICT",
              message:
                "This share was already revoked. Refresh to see the recorded reason.",
            });
          return share;
        }
        const [saved] = await tx
          .update(ownerDocumentShares)
          .set({
            revokedAt: sql`clock_timestamp()`,
            revokedBy: ctx.user.id,
            revokeReason: input.reason,
          })
          .where(eq(ownerDocumentShares.id, share.id))
          .returning();
        return saved!;
      }),
    ),
});
