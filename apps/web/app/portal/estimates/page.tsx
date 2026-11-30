"use client";
import Link from "next/link";
import { useState } from "react";
import { trpc } from "@/lib/trpc";
import { formatCurrency } from "@/lib/locale/format";
export default function PortalEstimates() {
  const [offset, setOffset] = useState(0);
  const query = trpc.estimateProposals.ownerList.useQuery(
    { offset },
    { retry: false },
  );
  return (
    <div className="space-y-5">
      <Link
        href="/portal"
        className="inline-flex min-h-11 items-center underline"
      >
        ← My pets
      </Link>
      <h1 className="text-2xl font-semibold">Estimates and proposals</h1>
      <p>
        Review the exact version your clinic shared before accepting or
        declining the whole proposal.
      </p>
      {query.isLoading ? (
        <p>Loading proposals…</p>
      ) : query.error ? (
        <div role="alert">
          <p>
            Proposals could not be loaded. Your access may have expired; contact
            your clinic if retrying does not help.
          </p>
          <button
            className="min-h-11 underline"
            onClick={() => void query.refetch()}
          >
            Retry
          </button>
        </div>
      ) : query.data?.length === 0 ? (
        <p>Your clinic has not shared any proposals yet.</p>
      ) : (
        <ul className="space-y-3">
          {query.data?.slice(0, 50).map((p) => (
            <li key={p.id}>
              <Link
                href={`/portal/estimates/${p.id}`}
                className="block space-y-2 rounded-lg border p-4"
              >
                <h2 className="font-semibold">
                  {p.snapshot.patientName ?? "Household estimate"} · Version{" "}
                  {p.version}
                </h2>
                <p>
                  {formatCurrency(
                    p.snapshot.total,
                    p.snapshot.currency,
                    p.snapshot.country,
                  )}{" "}
                  ·{" "}
                  {p.void
                    ? "Void"
                    : p.converted
                      ? "Converted to invoice"
                      : "Proposal"}
                </p>
                <p className="text-sm">
                  Valid until:{" "}
                  {p.snapshot.validUntil ?? "No expiry date specified"}
                </p>
              </Link>
            </li>
          ))}
        </ul>
      )}
      <div className="flex gap-4">
        {offset > 0 ? (
          <button
            className="min-h-11 underline"
            onClick={() => setOffset((n) => Math.max(0, n - 50))}
          >
            Previous
          </button>
        ) : null}
        {(query.data?.length ?? 0) > 50 ? (
          <button
            className="min-h-11 underline"
            onClick={() => setOffset((n) => n + 50)}
          >
            Next
          </button>
        ) : null}
      </div>
    </div>
  );
}
