import type { EstimateProposalSnapshot } from "@openpims/db";
import type { InvoiceData } from "../pdf";
import { formatCurrency } from "../locale/format";
export function proposalPdfData(
  snapshot: EstimateProposalSnapshot,
  version: number,
  createdAt: Date | string,
): InvoiceData {
  const fmt = (value: string) =>
    formatCurrency(value, snapshot.currency, snapshot.country);
  return {
    practiceName: snapshot.practiceName,
    practicePhone: snapshot.practicePhone ?? undefined,
    practiceEmail: snapshot.practiceEmail ?? undefined,
    clientName: snapshot.clientName,
    patientName: snapshot.patientName ?? undefined,
    invoiceDate: new Intl.DateTimeFormat("en-US", {
      dateStyle: "long",
      timeZone: snapshot.timezone ?? "UTC",
    }).format(new Date(createdAt)),
    dueDate: snapshot.validUntil ?? undefined,
    status: "proposal",
    isEstimate: true,
    publicationLabel: `Proposal version ${version}`,
    items: snapshot.items.map((item) => ({
      description: item.description,
      quantity: item.quantity,
      unitPrice: fmt(item.unitPrice),
      total: fmt(item.total),
    })),
    subtotal: fmt(snapshot.subtotal),
    tax: fmt(snapshot.tax),
    total: fmt(snapshot.total),
    paidAmount: fmt("0.00"),
    adjustedAmount: fmt("0.00"),
    balanceDue: fmt("0.00"),
  };
}
