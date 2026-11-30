import { sql } from "drizzle-orm";
import { invoices, patients } from "@openpims/db";

/** Every owner invoice surface, including saved payment links, uses current pet ownership. */
export function ownerInvoicePatientVisible() {
  return sql`(${invoices.patientId} is null or exists (
    select 1 from ${patients}
    where ${patients.id}=${invoices.patientId}
      and ${patients.practiceId}=${invoices.practiceId}
      and ${patients.clientId}=${invoices.clientId}
      and ${patients.deletedAt} is null
  ))`;
}
