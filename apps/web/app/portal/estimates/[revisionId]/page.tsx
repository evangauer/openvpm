"use client";
import Link from "next/link";
import { useParams } from "next/navigation";
import { useRef, useState } from "react";
import { trpc } from "@/lib/trpc";
import { browserUuid } from "@/lib/browser-uuid";
import { ProposalContent } from "@/components/billing/proposal-content";
import { proposalPdfData } from "@/lib/billing/proposal-pdf";
import { formatPortalDateTime } from "@/lib/portal/date";
export default function PortalEstimate() {
  const { revisionId } = useParams<{ revisionId: string }>(),
    [reviewed, setReviewed] = useState<string | null>(null);
  const query = trpc.estimateProposals.ownerDetail.useQuery(
    { revisionId },
    { retry: false },
  );
  const operation = useRef<{
    decision: "accepted" | "declined";
    hash: string;
    id: string;
  } | null>(null);
  const respond = trpc.estimateProposals.ownerDecide.useMutation({
    onSuccess: () => {
      setReviewed(null);
      void query.refetch();
    },
  });
  const data = query.data,
    read = Boolean(data && reviewed === data.contentHash);
  async function download() {
    if (!data) return;
    const { generateInvoicePdf } = await import("@/lib/pdf");
    generateInvoicePdf(
      proposalPdfData(data.snapshot, data.version, data.createdAt),
    ).save(`estimate-version-${data.version}.pdf`);
  }
  function decide(decision: "accepted" | "declined") {
    if (!data || !read) return;
    if (
      operation.current?.decision !== decision ||
      operation.current.hash !== data.contentHash
    )
      operation.current = {
        decision,
        hash: data.contentHash,
        id: browserUuid(),
      };
    respond.mutate({
      invoiceId: data.invoiceId,
      revisionId: data.id,
      expectedHash: data.contentHash,
      operationId: operation.current.id,
      decision,
      reviewed: true,
    });
  }
  return (
    <div className="space-y-5">
      <Link
        href="/portal/estimates"
        className="inline-flex min-h-11 items-center underline"
      >
        ← All proposals
      </Link>
      {query.isLoading ? (
        <p>Loading proposal…</p>
      ) : query.error || !data ? (
        <div role="alert">
          <h1>Proposal unavailable</h1>
          <p>Please contact your clinic if your access has expired.</p>
          <button
            className="min-h-11 underline"
            onClick={() => void query.refetch()}
          >
            Retry
          </button>
        </div>
      ) : (
        <>
          {!data.isCurrent ? (
            <p className="rounded-lg border border-amber-300 p-3">
              This is an earlier proposal version. Ask the clinic for the
              current version before responding.
            </p>
          ) : null}
          <ProposalContent snapshot={data.snapshot} version={data.version} />
          <button
            className="min-h-11 rounded-lg border px-4"
            onClick={() => void download()}
          >
            Download estimate PDF
          </button>
          {data.decision ? (
            <section
              className="space-y-2 rounded-lg border p-4"
              aria-label="Recorded proposal response"
            >
              <h2 className="font-semibold">
                {data.decision.decision === "accepted"
                  ? "Accepted"
                  : "Declined"}
              </h2>
              <p>
                {data.decision.ownerName} ·{" "}
                {data.decision.source === "owner_portal"
                  ? "Responded through the owner portal"
                  : `Recorded by clinic staff: ${data.decision.recorderName}`}
              </p>
              <p>
                {formatPortalDateTime(
                  data.decision.decidedAt,
                  data.snapshot.country,
                  data.snapshot.timezone,
                )}
              </p>
              {data.converted ? (
                <p>This accepted proposal was converted to an invoice.</p>
              ) : null}
            </section>
          ) : data.decisionUnavailableReason ? (
            <p role="status">{data.decisionUnavailableReason}</p>
          ) : (
            <section className="space-y-4 rounded-lg border p-4">
              <label className="flex min-h-11 items-start gap-3">
                <input
                  type="checkbox"
                  className="mt-1 h-5 w-5"
                  checked={read}
                  disabled={respond.isPending}
                  onChange={(event) =>
                    setReviewed(event.target.checked ? data.contentHash : null)
                  }
                />
                <span>
                  I reviewed this whole proposal version for{" "}
                  {data.snapshot.patientName ?? "my household"}, including every
                  line and the total.
                </span>
              </label>
              <div className="flex flex-wrap gap-3">
                <button
                  disabled={!read || respond.isPending || query.isFetching}
                  onClick={() => decide("accepted")}
                  className="min-h-11 rounded-lg bg-primary px-4 text-primary-foreground disabled:opacity-50"
                >
                  Accept whole proposal
                </button>
                <button
                  disabled={!read || respond.isPending || query.isFetching}
                  onClick={() => decide("declined")}
                  className="min-h-11 rounded-lg border px-4 disabled:opacity-50"
                >
                  Decline whole proposal
                </button>
              </div>
              <p className="text-sm">
                Your response is saved with your portal identity and time.
                Contact your clinic to discuss changes.
              </p>
            </section>
          )}
          {respond.error ? (
            <p role="alert">
              {respond.error.message}{" "}
              <button
                className="min-h-11 underline"
                onClick={() => void query.refetch()}
              >
                Refresh proposal
              </button>
            </p>
          ) : null}
        </>
      )}
    </div>
  );
}
