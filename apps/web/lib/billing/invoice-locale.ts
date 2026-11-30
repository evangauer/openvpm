import { sql } from "drizzle-orm";
import { invoices } from "@openpims/db";

/** Managed proposals/invoices retain their reviewed currency after clinic settings change. */
export function invoiceLocaleSql(field: "currency" | "country") {
  const fallback = field === "currency" ? sql`p.currency` : sql`p.country`;
  return sql<string>`coalesce(
    (select r.snapshot->>${field} from estimate_proposal_revisions r
      where r.practice_id=${invoices.practiceId} and r.invoice_id=${invoices.id}
        and (${invoices.isEstimate}=true or r.id=${invoices.acceptedEstimateRevisionId})
      order by r.version desc limit 1),
    (select ${fallback} from practices p where p.id=${invoices.practiceId} and p.deleted_at is null),
    ${field === "currency" ? "usd" : "US"})`;
}
