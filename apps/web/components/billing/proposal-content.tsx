import type { EstimateProposalSnapshot } from "@openpims/db";
import { formatCurrency } from "@/lib/locale/format";

/** Staff and owners review the same immutable whole-proposal contents. */
export function ProposalContent({
  snapshot,
  version,
}: {
  snapshot: EstimateProposalSnapshot;
  version: number;
}) {
  const fmt = (value: string) =>
    formatCurrency(value, snapshot.currency, snapshot.country);
  return (
    <section className="space-y-4" aria-label={`Proposal version ${version}`}>
      <div className="space-y-1 break-words">
        <h2 className="text-xl font-semibold">Estimate · Version {version}</h2>
        <p>{snapshot.practiceName}</p>
        <p>Owner: {snapshot.clientName}</p>
        {snapshot.patientName ? (
          <p>
            Patient: <strong>{snapshot.patientName}</strong>
          </p>
        ) : (
          <p>Household estimate</p>
        )}
        <p>Valid until: {snapshot.validUntil ?? "No expiry date specified"}</p>
      </div>
      <ol className="divide-y rounded-lg border px-4">
        {snapshot.items.map((item, index) => (
          <li key={item.id} className="space-y-2 py-4">
            <p className="break-words font-medium">
              {index + 1}. {item.description}
            </p>
            <div className="flex flex-wrap justify-between gap-2 text-sm">
              <span>
                {item.quantity} × {fmt(item.unitPrice)}
                {item.taxable ? " · Taxable" : " · Not taxable"}
              </span>
              <strong>{fmt(item.total)}</strong>
            </div>
          </li>
        ))}
      </ol>
      <dl className="ml-auto max-w-sm space-y-2 text-sm">
        <div className="flex justify-between gap-3">
          <dt>Subtotal</dt>
          <dd>{fmt(snapshot.subtotal)}</dd>
        </div>
        <div className="flex justify-between gap-3">
          <dt>
            Tax
            {snapshot.taxRatePercent !== null
              ? ` (${snapshot.taxRatePercent}%)`
              : ""}
          </dt>
          <dd>{fmt(snapshot.tax)}</dd>
        </div>
        <div className="flex justify-between gap-3 border-t pt-2 text-base font-semibold">
          <dt>Proposal total ({snapshot.currency.toUpperCase()})</dt>
          <dd>{fmt(snapshot.total)}</dd>
        </div>
      </dl>
      <p className="text-sm text-muted-foreground">
        Acceptance applies to this whole proposal version. It does not collect a
        payment or authorize a clinical procedure.
      </p>
    </section>
  );
}
