"use client";
import { browserUuid } from "@/lib/browser-uuid";
import { useState } from "react";
import { useSession } from "next-auth/react";
import { toast } from "sonner";
import { trpc } from "@/lib/trpc";
import { Button } from "@/components/ui/button";
import { PublicationHistory } from "./publication-history";
export function OwnerFileSharing({ patientId }: { patientId: string }) {
  const { data: session } = useSession();
  const canShare =
    session?.user.role === "admin" || session?.user.role === "veterinarian";
  const identity = trpc.ownerDocuments.identity.useQuery({ patientId });
  const files = trpc.records.listPatientFiles.useQuery({ patientId });
  const history = trpc.ownerDocuments.list.useQuery({ patientId });
  const [fileId, setFileId] = useState(""),
    [title, setTitle] = useState(""),
    [reviewedSource, setReviewedSource] = useState(""),
    [operation, setOperation] = useState("");
  const selected = files.data?.find((file) => file.id === fileId);
  const reviewSource = JSON.stringify({
    patientId,
    identity: identity.data,
    fileId: selected?.id,
    checksum: selected?.checksumSha256,
    version: selected?.objectVersionId,
    title,
  });
  const reviewed = reviewedSource === reviewSource;
  const publish = trpc.ownerDocuments.publishFile.useMutation({
    onSuccess: (result) => {
      if (result.revokedAt)
        toast.info(
          "This publication was revoked. Review and start a new share to publish again.",
        );
      else toast.success("Reviewed file shared in the owner portal");
      setFileId("");
      setTitle("");
      setReviewedSource("");
      void history.refetch();
    },
    onError: (e) => toast.error(e.message),
  });
  return (
    <section className="space-y-3 rounded-lg border p-4">
      <h3 className="font-semibold">Shared with owner</h3>
      <p className="text-sm text-muted-foreground">
        Only explicitly shared versions appear in the owner portal. Sharing does
        not send an email or record receipt.
      </p>
      {identity.data ? (
        <p className="text-sm">
          Patient: <strong>{identity.data.patientName}</strong> (
          {identity.data.species}) · Owner:{" "}
          <strong>{identity.data.clientName}</strong>
        </p>
      ) : null}
      {canShare ? (
        <div className="space-y-2">
          <label className="block text-sm">
            Document to review
            <select
              aria-label="Document to share"
              className="mt-1 min-h-11 w-full rounded border bg-background p-2"
              value={fileId}
              onChange={(e) => {
                setFileId(e.target.value);
                setTitle(
                  files.data?.find((f) => f.id === e.target.value)?.fileName ??
                    "",
                );
                setReviewedSource("");
                setOperation(browserUuid());
              }}
            >
              <option value="">Choose a verified document</option>
              {files.data
                ?.filter(
                  (f) =>
                    ["documents", "lab-results"].includes(f.category ?? "") &&
                    f.checksumSha256,
                )
                .map((f) => (
                  <option key={f.id} value={f.id}>
                    {f.fileName}
                  </option>
                ))}
            </select>
          </label>
          {selected ? (
            <>
              <a
                href={selected.fileUrl}
                target="_blank"
                rel="noreferrer"
                className="inline-flex min-h-11 items-center text-sm underline"
              >
                Open file for review: {selected.fileName}
              </a>
              <label className="block text-sm">
                Owner-facing document title
                <input
                  className="mt-1 min-h-11 w-full rounded border p-2"
                  value={title}
                  maxLength={255}
                  onChange={(e) => {
                    setTitle(e.target.value);
                    setReviewedSource("");
                    setOperation(browserUuid());
                  }}
                />
              </label>
              <label className="flex min-h-11 items-start gap-2 text-sm">
                <input
                  className="mt-1"
                  type="checkbox"
                  checked={reviewed}
                  onChange={(e) =>
                    setReviewedSource(e.target.checked ? reviewSource : "")
                  }
                />
                I reviewed this file and its contents for the patient and owner
                named above.
              </label>
              <Button
                disabled={
                  !reviewed ||
                  !title.trim() ||
                  !identity.data ||
                  identity.isFetching ||
                  files.isFetching ||
                  publish.isPending
                }
                onClick={() =>
                  publish.mutate({
                    patientId,
                    fileId: selected.id,
                    expectedClientId: identity.data!.clientId,
                    title,
                    expectedChecksum: selected.checksumSha256!,
                    expectedVersionId: selected.objectVersionId,
                    operationId: operation,
                    reviewed: true,
                  })
                }
              >
                Share reviewed document
              </Button>
            </>
          ) : null}
        </div>
      ) : null}
      {history.error || identity.error || files.error ? (
        <p role="alert" className="text-sm text-destructive">
          Sharing details could not be loaded.{" "}
          <button
            className="underline"
            onClick={() => {
              void history.refetch();
              void identity.refetch();
              void files.refetch();
            }}
          >
            Retry
          </button>
        </p>
      ) : null}
      <PublicationHistory
        shares={history.data ?? []}
        canRevoke={canShare}
        onChanged={() => void history.refetch()}
      />
      {!history.isLoading && history.data?.length === 0 ? (
        <p className="text-sm text-muted-foreground">
          No documents have been shared for this patient.
        </p>
      ) : null}
    </section>
  );
}
