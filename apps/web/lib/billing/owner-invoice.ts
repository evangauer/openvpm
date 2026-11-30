import { and, asc, eq, isNull, ne, sql } from "drizzle-orm";
import { TRPCError } from "@trpc/server";
import type { Database } from "@openpims/db/client";
import {
  clients,
  invoices,
  invoiceItems,
  invoiceAdjustments,
  patients,
  practices,
  payments,
  estimateProposalRevisions,
} from "@openpims/db";
import { invoiceLocaleSql } from "./invoice-locale";
import { ownerInvoicePatientVisible } from "./owner-invoice-access";
import {
  centsToMoney,
  invoiceBalanceCents,
  moneyToCents,
} from "./invoice-balance";
import { formatCurrency } from "../locale/format";
import { formatPortalDate } from "../portal/date";
import type { InvoiceData } from "../pdf";

export async function loadOwnerInvoice(
  db: Pick<Database, "select">,
  identity: { id: string; practiceId: string },
  invoiceId: string,
) {
  const [row] = await db
    .select({
      id: invoices.id,
      status: invoices.status,
      subtotal: invoices.subtotal,
      tax: invoices.tax,
      total: invoices.total,
      paidAmount: invoices.paidAmount,
      dueDate: invoices.dueDate,
      createdAt: invoices.createdAt,
      patientId: invoices.patientId,
      patientName: patients.name,
      clientFirstName: clients.firstName,
      clientLastName: clients.lastName,
      practiceName: practices.name,
      practicePhone: practices.phone,
      practiceEmail: practices.email,
      timezone: practices.timezone,
      currency: invoiceLocaleSql("currency"),
      country: invoiceLocaleSql("country"),
      acceptedVersion: estimateProposalRevisions.version,
    })
    .from(invoices)
    .innerJoin(
      clients,
      and(
        eq(clients.id, invoices.clientId),
        eq(clients.id, identity.id),
        eq(clients.practiceId, identity.practiceId),
        isNull(clients.deletedAt),
      ),
    )
    .innerJoin(
      practices,
      and(eq(practices.id, identity.practiceId), isNull(practices.deletedAt)),
    )
    .leftJoin(
      patients,
      and(
        eq(patients.id, invoices.patientId),
        eq(patients.practiceId, identity.practiceId),
        eq(patients.clientId, identity.id),
        isNull(patients.deletedAt),
      ),
    )
    .leftJoin(
      estimateProposalRevisions,
      and(
        eq(estimateProposalRevisions.id, invoices.acceptedEstimateRevisionId),
        eq(estimateProposalRevisions.practiceId, identity.practiceId),
        eq(estimateProposalRevisions.invoiceId, invoices.id),
      ),
    )
    .where(
      and(
        eq(invoices.id, invoiceId),
        eq(invoices.practiceId, identity.practiceId),
        eq(invoices.clientId, identity.id),
        eq(invoices.isEstimate, false),
        ne(invoices.status, "draft"),
        isNull(invoices.deletedAt),
        ownerInvoicePatientVisible(),
      ),
    )
    .limit(1)
    .for("share", { of: invoices });
  if (!row || (row.patientId && !row.patientName))
    throw new TRPCError({ code: "NOT_FOUND", message: "Invoice unavailable" });
  const scope = sql`exists(select 1 from ${invoices} where ${invoices.id}=${invoiceId} and ${invoices.practiceId}=${identity.practiceId} and ${invoices.clientId}=${identity.id} and ${invoices.deletedAt} is null)`;
  const items = await db
    .select({
      description: invoiceItems.description,
      quantity: invoiceItems.quantity,
      unitPrice: invoiceItems.unitPrice,
      total: invoiceItems.total,
      taxable: invoiceItems.taxable,
    })
    .from(invoiceItems)
    .where(
      and(
        eq(invoiceItems.invoiceId, invoiceId),
        scope,
        isNull(invoiceItems.deletedAt),
      ),
    )
    .orderBy(asc(invoiceItems.createdAt), asc(invoiceItems.id));
  const adjustments = await db
    .select({
      type: invoiceAdjustments.type,
      amount: invoiceAdjustments.amount,
      createdAt: invoiceAdjustments.createdAt,
    })
    .from(invoiceAdjustments)
    .where(
      and(
        eq(invoiceAdjustments.invoiceId, invoiceId),
        scope,
        isNull(invoiceAdjustments.deletedAt),
      ),
    )
    .orderBy(asc(invoiceAdjustments.createdAt));
  const paymentRows = await db
    .select({
      id: payments.id,
      amount: payments.amount,
      method: payments.method,
      receivedAt: payments.receivedAt,
      isRefund: sql<boolean>`${payments.amount}<0`,
    })
    .from(payments)
    .where(
      and(eq(payments.invoiceId, invoiceId), scope, isNull(payments.deletedAt)),
    )
    .orderBy(asc(payments.receivedAt), asc(payments.id));
  const adjustedCents = adjustments.reduce(
    (sum, a) => sum + moneyToCents(a.amount),
    0,
  );
  return {
    ...row,
    clientName: `${row.clientFirstName} ${row.clientLastName}`.trim(),
    items,
    adjustments,
    payments: paymentRows,
    adjustedAmount: centsToMoney(adjustedCents),
    balanceDue: centsToMoney(invoiceBalanceCents(row, adjustedCents)),
    payable:
      row.status !== "void" && invoiceBalanceCents(row, adjustedCents) > 0,
    downloadUrl: `/api/portal/invoices/${row.id}/pdf`,
  };
}
export function ownerInvoicePdfData(
  d: Awaited<ReturnType<typeof loadOwnerInvoice>>,
): InvoiceData {
  const fmt = (amount: string) => formatCurrency(amount, d.currency, d.country);
  return {
    practiceName: d.practiceName,
    practicePhone: d.practicePhone ?? undefined,
    practiceEmail: d.practiceEmail ?? undefined,
    clientName: d.clientName,
    patientName: d.patientName ?? undefined,
    invoiceDate: formatPortalDate(d.createdAt, d.country, d.timezone),
    dueDate: d.dueDate
      ? formatPortalDate(d.dueDate, d.country, d.timezone)
      : undefined,
    status: d.status,
    publicationLabel: d.acceptedVersion
      ? `From accepted proposal version ${d.acceptedVersion}`
      : undefined,
    items: d.items.map((item) => ({
      ...item,
      unitPrice: fmt(item.unitPrice),
      total: fmt(item.total),
    })),
    subtotal: fmt(d.subtotal),
    tax: fmt(d.tax),
    total: fmt(d.total),
    paidAmount: fmt(d.paidAmount),
    adjustedAmount: fmt(d.adjustedAmount),
    balanceDue: fmt(d.balanceDue),
  };
}
