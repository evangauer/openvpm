import { sql, type SQL } from "drizzle-orm";
import type { Database } from "@openpims/db/client";
import { TRPCError } from "@trpc/server";
function unresolvedCollection(invoiceId: SQL) {
  return sql`select 1 from wellness_collections where invoice_id = ${invoiceId} and state not in ('succeeded', 'cancelled')`;
}

// Project with the invoice so that checkout sees the balance and reservation
// from the same snapshot. Webhooks must still check again under lock.
export function wellnessCollectionReserved() {
  return sql<boolean>`exists (${unresolvedCollection(sql`invoices.id`)})`;
}

/** Caller holds invoice row lock. Used before another flow captures funds. */
export async function assertNoWellnessCollection(
  db: Database,
  invoiceId: string,
) {
  const rows = await db.execute(
    sql`${unresolvedCollection(sql`${invoiceId}::uuid`)} limit 1`,
  );
  if (rows.length)
    throw new TRPCError({
      code: "CONFLICT",
      message:
        "Automatic payment is reserved or awaiting reconciliation. Resolve it in Wellness payments before recording another payment.",
    });
}
