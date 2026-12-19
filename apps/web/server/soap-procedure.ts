import { auditLog } from "@openpims/db";
import { z } from "zod";
import { protectedProcedure } from "./trpc";

// Only identifiers and workflow state may leave the chart. Strip extra fields
// even if a resolver accidentally passes a whole record instead of its IDs.
const soapChanges = z.object({
  patientId: z.string().guid(),
  appointmentId: z.string().guid().nullish(),
  noteId: z.string().guid().optional(),
  sourceNoteId: z.string().guid().optional(),
  revision: z.number().int().optional(),
  outcome: z
    .enum(["saved", "conflict", "already_finalized", "finalized", "discarded"])
    .optional(),
  replayed: z.boolean().optional(),
});

/** Audit successful writes inside the protected procedure's tenant transaction. */
export function soapProcedure(entityType: "records" | "ai") {
  return protectedProcedure
    .meta({ soapAudit: true })
    .use(async ({ ctx, next, path }) => {
      let entry:
        | { entityId: string | null; changes: z.infer<typeof soapChanges> }
        | undefined;
      const result = await next({
        ctx: {
          setSoapAudit(
            entityId: string | null,
            changes: z.infer<typeof soapChanges>,
          ) {
            entry = { entityId, changes: soapChanges.parse(changes) };
          },
        },
      });
      if (!result.ok) return result;
      if (!entry) throw new Error("Missing SOAP audit metadata");
      await ctx.db.insert(auditLog).values({
        practiceId: ctx.practiceId,
        userId: ctx.user.id,
        entityType,
        action: path.slice(path.lastIndexOf(".") + 1),
        ...entry,
        ipAddress: ctx.ip ?? null,
      });
      return result;
    });
}
