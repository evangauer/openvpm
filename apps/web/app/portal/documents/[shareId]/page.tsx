"use client";
import Link from "next/link";
import { useParams } from "next/navigation";
import { trpc } from "@/lib/trpc";
import { AftercareContent } from "@/components/owner-documents/aftercare-content";
export default function PortalDocument() {
  const { shareId } = useParams<{ shareId: string }>();
  const query = trpc.portal.getDocument.useQuery(
    { id: shareId },
    { retry: false },
  );
  const d = query.data;
  return (
    <div className="space-y-5">
      <Link
        href="/portal/documents"
        className="inline-flex min-h-11 items-center text-sm text-primary"
      >
        ← All shared documents
      </Link>
      {query.isLoading ? (
        <p>Loading document…</p>
      ) : query.error || !d ? (
        <div role="alert">
          <h1 className="text-xl font-semibold">Document unavailable</h1>
          <p>
            This version may no longer be shared. Please contact your clinic.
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
          <h1 className="text-2xl font-semibold break-words">{d.title}</h1>
          {!d.snapshot ? (
            <p className="break-words">
              For {d.patientName}
              {d.species ? ` (${d.species})` : ""} · Owner: {d.clientName}
            </p>
          ) : null}
          <p className="text-sm text-gray-600">
            Version {d.version} · Shared by {d.publisherName} on{" "}
            {new Date(d.publishedAt).toLocaleDateString()}
          </p>
          {!d.isCurrent ? (
            <p className="rounded-lg border border-amber-300 bg-amber-50 p-3 text-sm">
              This is an earlier shared version.{" "}
              {d.newerShareId ? (
                <Link
                  className="underline"
                  href={`/portal/documents/${d.newerShareId}`}
                >
                  Read the newer version.
                </Link>
              ) : (
                "Ask your clinic for the current instructions."
              )}
            </p>
          ) : null}
          {d.snapshot ? <AftercareContent snapshot={d.snapshot} /> : null}
          <a
            href={d.downloadUrl}
            download
            className="inline-flex min-h-11 items-center rounded-lg bg-primary px-4 py-2 font-medium text-white"
          >
            {d.kind === "aftercare"
              ? "Download aftercare PDF"
              : "Download shared document"}
          </a>
        </>
      )}
    </div>
  );
}
