import { sql } from "drizzle-orm";
import type { Database } from "@openpims/db/client";
import { TRPCError } from "@trpc/server";
/** Caller holds invoice row lock. Used before another flow captures funds. */
export async function assertNoWellnessCollection(
  db: Database,
  invoiceId: string,
) {
  const rows = await db.execute(
    sql`select id from wellness_collections where invoice_id = ${invoiceId}::uuid and state not in ('succeeded', 'cancelled') limit 1`,
  );
  if (rows.length)
    throw new TRPCError({
      code: "CONFLICT",
      message:
        "Automatic payment is reserved or awaiting reconciliation. Resolve it in Wellness payments before recording another payment.",
    });
}
