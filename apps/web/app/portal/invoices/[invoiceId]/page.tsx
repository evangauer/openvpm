"use client";
import Link from "next/link";
import { useParams } from "next/navigation";
import { trpc } from "@/lib/trpc";
import { formatCurrency } from "@/lib/locale/format";
import { formatPortalDate } from "@/lib/portal/date";
export default function OwnerInvoice() {
  const { invoiceId } = useParams<{ invoiceId: string }>(),
    query = trpc.portal.getInvoice.useQuery(
      { id: invoiceId },
      { retry: false },
    ),
    d = query.data;
  const fmt = (amount: string) =>
    formatCurrency(amount, d?.currency ?? "usd", d?.country ?? "US");
  return (
    <div className="space-y-5">
      <Link
        href="/portal/invoices"
        className="inline-flex min-h-11 items-center underline"
      >
        ← Invoices
      </Link>
      {query.isLoading ? (
        <p>Loading invoice…</p>
      ) : query.error || !d ? (
        <div role="alert">
          <h1>Invoice unavailable</h1>
          <p>
            It may not have been issued yet, or your access may have expired.
            Contact your clinic for help.
          </p>
          <button
            className="min-h-11 underline"
            onClick={() => void query.refetch()}
          >
            Retry
          </button>
        </div>
      ) : (
        <>
          <header className="space-y-2 break-words">
            <h1 className="text-2xl font-semibold">Invoice</h1>
            <p>{d.practiceName}</p>
            <p>
              Owner: {d.clientName}
              {d.patientName ? ` · Patient: ${d.patientName}` : ""}
            </p>
            <p>
              Status: <strong>{d.status}</strong>
            </p>
            {d.acceptedVersion ? (
              <p>From accepted proposal version {d.acceptedVersion}</p>
            ) : null}
            {d.dueDate ? (
              <p>Due: {formatPortalDate(d.dueDate, d.country, d.timezone)}</p>
            ) : null}
          </header>
          {d.status === "void" ? (
            <p className="rounded-lg border p-3">
              This invoice is void. Do not pay it.
            </p>
          ) : null}
          <ul className="divide-y rounded-lg border px-4">
            {d.items.map((item, index) => (
              <li key={index} className="space-y-2 py-3">
                <p className="break-words font-medium">{item.description}</p>
                <div className="flex flex-wrap justify-between gap-2 text-sm">
                  <span>
                    {item.quantity} × {fmt(item.unitPrice)} ·{" "}
                    {item.taxable ? "Taxable" : "Not taxable"}
                  </span>
                  <strong>{fmt(item.total)}</strong>
                </div>
              </li>
            ))}
          </ul>
          <dl className="space-y-2 rounded-lg border p-4">
            {[
              ["Subtotal", d.subtotal],
              ["Tax", d.tax],
              ["Total", d.total],
              ["Payments less refunds", d.paidAmount],
              ["Credits / write-offs", d.adjustedAmount],
              [
                d.status === "void"
                  ? "Historical balance (void)"
                  : "Balance due",
                d.balanceDue,
              ],
            ].map(([label, amount]) => (
              <div key={label} className="flex justify-between gap-4">
                <dt>{label}</dt>
                <dd>{fmt(amount!)}</dd>
              </div>
            ))}
          </dl>
          <a
            className="inline-flex min-h-11 items-center rounded-lg bg-primary px-4 text-primary-foreground"
            href={d.downloadUrl}
            download
          >
            Download invoice PDF
          </a>
          {d.payable ? (
            <p>
              <Link
                className="inline-flex min-h-11 items-center underline"
                href="/portal/invoices"
              >
                Return to invoices for available payment options
              </Link>
            </p>
          ) : null}
          {d.payments.length ? (
            <section>
              <h2 className="font-semibold">Payments and refunds</h2>
              <ul className="divide-y">
                {d.payments.map((payment) => (
                  <li
                    key={payment.id}
                    className="flex flex-wrap justify-between gap-2 py-3"
                  >
                    <span>
                      {payment.isRefund ? "Refund" : "Payment recorded"} ·{" "}
                      {formatPortalDate(
                        payment.receivedAt,
                        d.country,
                        d.timezone,
                      )}{" "}
                      · {payment.method}
                    </span>
                    <strong>{fmt(payment.amount)}</strong>
                  </li>
                ))}
              </ul>
            </section>
          ) : null}
          {d.adjustments.length ? (
            <section>
              <h2 className="font-semibold">Credits and write-offs</h2>
              <ul>
                {d.adjustments.map((a, index) => (
                  <li key={index} className="flex justify-between gap-3 py-2">
                    <span>
                      {a.type === "credit" ? "Credit" : "Write-off"} ·{" "}
                      {formatPortalDate(a.createdAt, d.country, d.timezone)}
                    </span>
                    <strong>{fmt(a.amount)}</strong>
                  </li>
                ))}
              </ul>
            </section>
          ) : null}
        </>
      )}
    </div>
  );
}
