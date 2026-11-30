"use client";
import { browserUuid } from "@/lib/browser-uuid";
import { useState } from "react";
import { toast } from "sonner";
import { trpc } from "@/lib/trpc";
import { Button } from "@/components/ui/button";
import * as Dialog from "@radix-ui/react-dialog";
import { PublicationHistory } from "./publication-history";
import { AftercareContent } from "./aftercare-content";
export function AftercareShare({
  appointmentId,
  patientId,
  canPublish,
}: {
  appointmentId: string;
  patientId: string;
  canPublish: boolean;
}) {
  const [open, setOpen] = useState(false),
    [reviewedHash, setReviewedHash] = useState(""),
    [operation, setOperation] = useState("");
  const preview = trpc.ownerDocuments.previewAftercare.useQuery(
    { appointmentId },
    { enabled: open && canPublish, staleTime: 0 },
  );
  const reviewSource = preview.data
    ? JSON.stringify([
        preview.data.contentHash,
        preview.data.patientId,
        preview.data.clientId,
      ])
    : "";
  const history = trpc.ownerDocuments.list.useQuery({
    patientId,
    appointmentId,
  });
  const publish = trpc.ownerDocuments.publishAftercare.useMutation({
    onSuccess: (result) => {
      if (result.revokedAt)
        toast.info(
          "This publication was revoked. Review and start a new share to publish again.",
        );
      else toast.success("Reviewed aftercare shared in the owner portal");
      setOpen(false);
      void history.refetch();
    },
    onError: (e) => toast.error(e.message),
  });
  return (
    <div className="space-y-2 rounded-lg border bg-background p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h4 className="font-medium">Owner portal aftercare</h4>
          <p className="text-xs text-muted-foreground">
            Share only the reviewed finalized instructions. Sharing does not
            record delivery or owner acknowledgment.
          </p>
        </div>
        {canPublish && (
          <Button
            className="min-h-11"
            variant="outline"
            size="sm"
            onClick={() => {
              setReviewedHash("");
              setOperation(browserUuid());
              setOpen(true);
            }}
          >
            Review and share in owner portal
          </Button>
        )}
      </div>
      {history.error ? (
        <p role="alert" className="text-sm text-destructive">
          Sharing history could not be loaded.{" "}
          <button className="underline" onClick={() => void history.refetch()}>
            Retry
          </button>
        </p>
      ) : null}
      <PublicationHistory
        shares={history.data?.filter((s) => s.kind === "aftercare") ?? []}
        canRevoke={canPublish}
        onChanged={() => void history.refetch()}
      />

      <Dialog.Root
        open={open}
        onOpenChange={(value) => {
          if (!publish.isPending) setOpen(value);
        }}
      >
        <Dialog.Portal>
          <Dialog.Overlay className="fixed inset-0 z-50 bg-black/50" />
          <Dialog.Content className="fixed left-1/2 top-1/2 z-50 max-h-[85dvh] w-[calc(100%-2rem)] max-w-2xl -translate-x-1/2 -translate-y-1/2 overflow-y-auto rounded-lg border bg-background p-4 shadow-xl">
            <div className="mb-4 space-y-2">
              <Dialog.Title>Review owner aftercare</Dialog.Title>
              <Dialog.Description>
                The owner will see this exact saved version. Future amendments
                require a new share action.
              </Dialog.Description>
            </div>
            {preview.isLoading ? (
              <p>Loading finalized instructions…</p>
            ) : preview.error ? (
              <p role="alert">{preview.error.message}</p>
            ) : preview.data ? (
              <>
                <AftercareContent snapshot={preview.data.snapshot} />
                <label className="flex min-h-11 items-start gap-2 rounded-lg border p-3 text-sm">
                  <input
                    type="checkbox"
                    checked={reviewedHash === reviewSource}
                    onChange={(e) =>
                      setReviewedHash(e.target.checked ? reviewSource : "")
                    }
                    className="mt-1"
                  />
                  I reviewed these finalized instructions for this patient and
                  owner, including medications and follow-up.
                </label>
                <Button
                  disabled={
                    reviewedHash !== reviewSource ||
                    publish.isPending ||
                    preview.isFetching
                  }
                  onClick={() =>
                    publish.mutate({
                      appointmentId,
                      expectedPatientId: preview.data!.patientId,
                      expectedClientId: preview.data!.clientId,
                      expectedHash: preview.data!.contentHash,
                      operationId: operation,
                      reviewed: true,
                    })
                  }
                >
                  {publish.isPending ? "Sharing…" : "Share reviewed version"}
                </Button>
              </>
            ) : null}
            <Dialog.Close asChild>
              <Button
                variant="outline"
                disabled={publish.isPending}
                className="mt-3"
              >
                Close review
              </Button>
            </Dialog.Close>
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>
    </div>
  );
}
