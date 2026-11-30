"use client";
import Link from "next/link";
import { useState } from "react";
import { trpc } from "@/lib/trpc";
export default function PortalDocuments() {
  const [offset, setOffset] = useState(0);
  const query = trpc.portal.getDocuments.useQuery({ offset });
  return (
    <div className="space-y-5">
      <Link
        href="/portal"
        className="inline-flex min-h-11 items-center text-sm text-primary"
      >
        ← Back to my pets
      </Link>
      <h1 className="text-2xl font-semibold">Documents and aftercare</h1>
      <p className="text-sm text-gray-600">
        Reviewed versions your clinic has chosen to share with you.
      </p>
      {query.isLoading ? (
        <p>Loading shared documents…</p>
      ) : query.error ? (
        <p role="alert">
          Documents could not be loaded.{" "}
          <button
            className="underline min-h-11"
            onClick={() => void query.refetch()}
          >
            Retry
          </button>
        </p>
      ) : query.data?.length === 0 ? (
        <p>Your clinic has not shared any documents yet.</p>
      ) : (
        <ul className="space-y-3">
          {query.data?.slice(0, 50).map((d) => (
            <li key={d.id}>
              <Link
                href={`/portal/documents/${d.id}`}
                className="block rounded-xl border p-4 hover:border-primary"
              >
                <h2 className="font-semibold">{d.title}</h2>
                <p className="text-sm">
                  {d.patientName} · Version {d.version}
                </p>
                <p className="text-xs text-gray-500">
                  Shared by {d.publisherName} ·{" "}
                  {new Date(d.publishedAt).toLocaleDateString()}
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
            More documents
          </button>
        ) : null}
      </div>
    </div>
  );
}
