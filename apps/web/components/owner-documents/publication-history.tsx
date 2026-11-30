"use client";
import { useState } from "react";
import { toast } from "sonner";
import type { ownerDocumentShares } from "@openpims/db";
import { trpc } from "@/lib/trpc";
import { Button } from "@/components/ui/button";
type Share = typeof ownerDocumentShares.$inferSelect;
export function PublicationHistory({
  shares,
  canRevoke,
  onChanged,
}: {
  shares: Share[];
  canRevoke: boolean;
  onChanged: () => void;
}) {
  const [selected, setSelected] = useState<string | null>(null),
    [reason, setReason] = useState("");
  const revoke = trpc.ownerDocuments.revoke.useMutation({
    onSuccess: () => {
      setSelected(null);
      setReason("");
      onChanged();
      toast.success("Owner access to this version revoked");
    },
    onError: (e) => toast.error(e.message),
  });
  return (
    <ul className="space-y-3">
      {shares.map((share) => (
        <li key={share.id} className="rounded-lg border p-3 text-sm">
          <p className="font-medium">
            {share.title} · Version {share.version}
          </p>
          <p className="text-xs text-muted-foreground">
            {share.revokedAt ? "Revoked" : "Shared"} · {share.publisherName} ·{" "}
            {new Date(share.publishedAt).toLocaleString()}
          </p>
          {share.revokedAt ? (
            <p className="mt-1 text-xs">Reason: {share.revokeReason}</p>
          ) : canRevoke ? (
            <>
              <Button
                size="sm"
                variant="outline"
                className="mt-2 min-h-11"
                onClick={() => {
                  setSelected(share.id);
                  setReason("");
                }}
              >
                Revoke owner access
              </Button>
              {selected === share.id ? (
                <div className="mt-2 space-y-2">
                  <label className="block">
                    Reason for revoking this version
                    <textarea
                      aria-label="Revocation reason"
                      value={reason}
                      onChange={(e) => setReason(e.target.value)}
                      maxLength={2000}
                      className="mt-1 min-h-20 w-full rounded border p-2"
                    />
                  </label>
                  <p className="text-xs text-muted-foreground">
                    This removes portal access to this version. Previously
                    downloaded copies cannot be recalled.
                  </p>
                  <Button
                    disabled={reason.trim().length < 5 || revoke.isPending}
                    onClick={() => revoke.mutate({ id: share.id, reason })}
                  >
                    Confirm revocation
                  </Button>
                </div>
              ) : null}
            </>
          ) : null}
        </li>
      ))}
    </ul>
  );
}
