import { allottedPreviewState } from "@/lib/billing/preview-allotments";
import { and, eq, inArray, isNull } from "drizzle-orm";
import { forms, practices, previewReservations } from "@openpims/db";
import type { Database } from "@openpims/db/client";
import { billingEnforced, hasHostedFullAccess } from "@/lib/billing/plans";
import { storedForm } from "./server";

/**
 * A link form an owner can reach at /f/<link>, with its practice. Published
 * and paused forms resolve (a paused page says the form is closed); drafts,
 * deleted forms, practices on a recovery hold and, on the hosted service,
 * practices without access do not. Run in a system scope: the link is the
 * only key a visitor has.
 */
export async function livePublicForm(db: Pick<Database, "select">, linkId: string) {
  const [publishedLink, requestId] = linkId.split(".");
  const [row] = await db
    .select({
      form: forms,
      practice: {
        id: practices.id,
        name: practices.name,
        phone: practices.phone,
        logoUrl: practices.logoUrl,
        subscriptionTier: practices.subscriptionTier,
        billingStatus: practices.billingStatus,
        trialEndsAt: practices.trialEndsAt,
        previewEndsAt: practices.previewEndsAt,
        stripeSubscriptionId: practices.stripeSubscriptionId,
      },
    })
    .from(forms)
    .innerJoin(
      practices,
      and(eq(practices.id, forms.practiceId), isNull(practices.deletedAt), eq(practices.recoveryHold, false)),
    )
    .where(
      and(
        eq(forms.linkId, publishedLink!),
        eq(forms.use, "link"),
        inArray(forms.status, ["published", "paused"]),
        isNull(forms.deletedAt),
      ),
    )
    .limit(1);
  if (!row) return null;
  if (
    billingEnforced() &&
    !(requestId && allottedPreviewState(row.practice) === "active") &&
    !hasHostedFullAccess(row.practice.subscriptionTier, row.practice.billingStatus, row.practice.trialEndsAt)
  )
    return null;
  if (requestId) {
    const [issued] = await db.select({ key: previewReservations.sourceKey }).from(previewReservations)
      .where(and(eq(previewReservations.practiceId, row.practice.id), eq(previewReservations.resource, "forms"),
        eq(previewReservations.sourceKey, `${row.form.id}:${requestId}`))).limit(1);
    if (!issued) return null;
  }
  const definition = storedForm(row.form.definition);
  if (!definition) return null;
  return { row: row.form, practice: row.practice, definition, requestId };
}
