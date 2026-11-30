"use client";
import Link from "next/link";
import { useParams } from "next/navigation";
import { useRef, useState } from "react";
import { useSession } from "next-auth/react";
import { trpc } from "@/lib/trpc";
import { browserUuid } from "@/lib/browser-uuid";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { ProposalContent } from "@/components/billing/proposal-content";
import { proposalPdfData } from "@/lib/billing/proposal-pdf";
import { formatPortalDateTime } from "@/lib/portal/date";
import { toast } from "sonner";
import { useUnsavedChangesGuard } from "@/lib/use-unsaved-changes-guard";

function localNow() {
  const date = new Date();
  date.setMinutes(date.getMinutes() - date.getTimezoneOffset());
  return date.toISOString().slice(0, 23);
}
export default function EstimatePage() {
  const { id } = useParams<{ id: string }>(),
    { data: session } = useSession();
  const canManage = ["admin", "front_desk"].includes(session?.user?.role ?? "");
  const query = trpc.estimateProposals.get.useQuery(
    { invoiceId: id },
    { retry: false },
  );
  const [reviewed, setReviewed] = useState<string | null>(null),
    [recording, setRecording] = useState(false),
    [ownerName, setOwnerName] = useState(""),
    [channel, setChannel] = useState<
      "in_person" | "phone" | "email" | "portal"
    >("in_person"),
    [decision, setDecision] = useState<"accepted" | "declined">("accepted"),
    [decidedAt, setDecidedAt] = useState(localNow),
    [note, setNote] = useState("");
  const operation = useRef<{ fingerprint: string; id: string } | null>(null),
    prepareId = useRef<string | null>(null);
  const utils = trpc.useUtils();
  const refresh = () => {
    void query.refetch();
    void utils.billing.invalidate();
  };
  const prepare = trpc.estimateProposals.prepare.useMutation({
    onSuccess: refresh,
    onError: (error) => toast.error(error.message),
  });
  const publish = trpc.estimateProposals.publish.useMutation({
    onSuccess: () => {
      toast.success("Proposal shared in the owner portal. No email was sent.");
      refresh();
    },
    onError: (error) => toast.error(error.message),
  });
  const record = trpc.estimateProposals.recordDecision.useMutation({
    onSuccess: () => {
      toast.success("Owner response recorded with staff attribution.");
      setRecording(false);
      setNote("");
      refresh();
    },
    onError: (error) => toast.error(error.message),
  });
  const convert = trpc.billing.convertEstimateToInvoice.useMutation({
    onSuccess: () => {
      toast.success("Accepted proposal converted to a draft invoice.");
    },
    onError: (error) => toast.error(error.message),
    onSettled: async () => {
      await Promise.all([
        query.refetch(),
        utils.billing.invalidate(),
        utils.inventory.list.invalidate(),
        utils.encounters.invalidate(),
      ]);
    },
  });
  useUnsavedChangesGuard(
    recording && (ownerName.length > 0 || note.length > 0),
    "Discard this unsaved owner-response record?",
  );
  const data = query.data,
    current = data?.current,
    response = data?.decisions.find((d) => d.revisionId === current?.id);
  const fingerprint = current ? `${current.id}:${current.contentHash}` : null,
    reviewComplete = Boolean(fingerprint && reviewed === fingerprint);
  const busy =
    prepare.isPending ||
    publish.isPending ||
    record.isPending ||
    convert.isPending;
  async function download() {
    if (!current) return;
    const { generateInvoicePdf } = await import("@/lib/pdf");
    generateInvoicePdf(
      proposalPdfData(current.snapshot, current.version, current.createdAt),
    ).save(`estimate-version-${current.version}.pdf`);
  }
  if (query.isLoading) return <p>Loading saved proposal…</p>;
  if (query.error || !data)
    return (
      <div role="alert">
        <h1>Proposal unavailable</h1>
        <p>{query.error?.message}</p>
        <Button onClick={() => void query.refetch()}>Retry</Button>
      </div>
    );
  return (
    <div className="mx-auto max-w-3xl space-y-6">
      <Link
        href="/billing"
        className="inline-flex min-h-11 items-center text-sm underline"
      >
        ← Billing
      </Link>
      {!current ? (
        <section className="space-y-4">
          <h1 className="text-xl font-semibold">Review saved estimate</h1>
          <p>
            Create a reviewable version from the saved lines and totals. This
            does not imply previous owner consent or change the saved prices.
          </p>
          {canManage ? (
            <Button
              disabled={busy || !data.invoice.isEstimate}
              onClick={() => {
                prepareId.current ??= browserUuid();
                prepare.mutate({
                  invoiceId: id,
                  expectedUpdatedAt: new Date(data.invoice.updatedAt),
                  operationId: prepareId.current,
                });
              }}
            >
              Prepare saved proposal
            </Button>
          ) : (
            <p>Ask billing staff to prepare this saved estimate.</p>
          )}
        </section>
      ) : (
        <>
          <ProposalContent
            snapshot={current.snapshot}
            version={current.version}
          />
          <div className="flex flex-wrap gap-3">
            <Button variant="outline" onClick={() => void download()}>
              Download estimate PDF
            </Button>
            {canManage &&
            data.invoice.isEstimate &&
            data.invoice.status !== "void" ? (
              <Link
                className="inline-flex min-h-11 items-center rounded-md border px-4 text-sm"
                href={`/billing/new?estimateId=${id}`}
              >
                Edit saved estimate
              </Link>
            ) : null}
          </div>
          {!data.invoice.isEstimate ? (
            <p className="rounded-lg border p-4">
              Converted to an invoice from the accepted version.{" "}
              <Link className="underline" href="/billing">
                Open Billing
              </Link>
            </p>
          ) : data.invoice.status === "void" ? (
            <p>This estimate is void and cannot be accepted or converted.</p>
          ) : canManage ? (
            <section className="space-y-4 rounded-lg border p-4">
              <label className="flex min-h-11 items-start gap-3">
                <input
                  className="mt-1 h-5 w-5"
                  type="checkbox"
                  checked={reviewComplete}
                  onChange={(event) =>
                    setReviewed(event.target.checked ? fingerprint : null)
                  }
                />
                <span>
                  I reviewed this exact version, owner, patient, line items and
                  totals.
                </span>
              </label>
              {!current.publishedAt ? (
                <Button
                  disabled={!reviewComplete || busy || query.isFetching}
                  onClick={() =>
                    publish.mutate({
                      invoiceId: id,
                      revisionId: current.id,
                      expectedHash: current.contentHash,
                      reviewed: true,
                    })
                  }
                >
                  Share reviewed proposal in owner portal
                </Button>
              ) : (
                <p>
                  Shared in the owner portal. Sharing does not send an email or
                  record acceptance.
                </p>
              )}
              {response ? (
                <div className="space-y-2">
                  <p>
                    <strong>
                      {response.decision === "accepted"
                        ? "Accepted"
                        : "Declined"}
                    </strong>{" "}
                    by {response.ownerName} ·{" "}
                    {response.source === "owner_portal"
                      ? "Owner portal response"
                      : `Recorded by staff: ${response.recorderName} (${response.channel.replace("_", " ")})`}
                  </p>
                  <p className="text-sm">
                    Decision:{" "}
                    {formatPortalDateTime(
                      response.decidedAt,
                      current.snapshot.country,
                      current.snapshot.timezone,
                    )}
                  </p>
                  {response.decision === "accepted" ? (
                    <Button
                      disabled={!reviewComplete || busy || query.isFetching}
                      onClick={() =>
                        convert.mutate({
                          id,
                          expectedUpdatedAt: new Date(data.invoice.updatedAt),
                          acceptedRevisionId: current.id,
                          acceptedDecisionId: response.id,
                          expectedHash: current.contentHash,
                        })
                      }
                    >
                      Convert accepted version to invoice
                    </Button>
                  ) : (
                    <p>
                      Save and share a new version before requesting another
                      response.
                    </p>
                  )}
                </div>
              ) : current.publishedAt ? (
                <>
                  <Button
                    variant="outline"
                    disabled={busy || !reviewComplete}
                    onClick={() => {
                      setRecording(!recording);
                      setOwnerName(current.snapshot.clientName);
                      setDecidedAt(localNow());
                    }}
                  >
                    Record owner response received elsewhere
                  </Button>
                  {recording ? (
                    <form
                      className="space-y-3 border-t pt-4"
                      onSubmit={(event) => {
                        event.preventDefault();
                        const payload = {
                          invoiceId: id,
                          revisionId: current.id,
                          expectedHash: current.contentHash,
                          reviewed: true as const,
                          ownerName: ownerName.trim(),
                          channel,
                          decision,
                          decidedAt: new Date(decidedAt),
                          note: note.trim() || undefined,
                        };
                        const key = JSON.stringify(payload);
                        if (operation.current?.fingerprint !== key)
                          operation.current = {
                            fingerprint: key,
                            id: browserUuid(),
                          };
                        record.mutate({
                          ...payload,
                          operationId: operation.current.id,
                        });
                      }}
                    >
                      <p>
                        This records a response received from the owner. It is
                        not an owner portal signature or clinical consent.
                      </p>
                      <label className="block">
                        Owner who responded
                        <Input
                          value={ownerName}
                          onChange={(event) => setOwnerName(event.target.value)}
                          maxLength={600}
                          required
                        />
                      </label>
                      <label className="block">
                        Response
                        <select
                          className="min-h-11 w-full rounded-md border p-2"
                          value={decision}
                          onChange={(event) =>
                            setDecision(event.target.value as typeof decision)
                          }
                        >
                          <option value="accepted">
                            Accepted whole proposal
                          </option>
                          <option value="declined">
                            Declined whole proposal
                          </option>
                        </select>
                      </label>
                      <label className="block">
                        Received through
                        <select
                          className="min-h-11 w-full rounded-md border p-2"
                          value={channel}
                          onChange={(event) =>
                            setChannel(event.target.value as typeof channel)
                          }
                        >
                          <option value="in_person">In person</option>
                          <option value="phone">Phone</option>
                          <option value="email">Email</option>
                          <option value="portal">Portal conversation</option>
                        </select>
                      </label>
                      <label className="block">
                        Decision time (your device timezone)
                        <Input
                          type="datetime-local"
                          step="0.001"
                          value={decidedAt}
                          required
                          onChange={(event) => setDecidedAt(event.target.value)}
                        />
                      </label>
                      <label className="block">
                        Staff record note (optional)
                        <Input
                          value={note}
                          maxLength={2000}
                          onChange={(event) => setNote(event.target.value)}
                        />
                      </label>
                      <Button
                        disabled={
                          busy ||
                          !reviewComplete ||
                          !ownerName.trim() ||
                          !decidedAt
                        }
                      >
                        Save staff-recorded response
                      </Button>
                    </form>
                  ) : null}
                </>
              ) : null}
            </section>
          ) : null}
          <section>
            <h2 className="font-semibold">Version history</h2>
            <ol className="divide-y">
              {data.history.map((version) => (
                <li key={version.id} className="py-3">
                  <details>
                    <summary className="min-h-11 cursor-pointer">
                      Version {version.version} ·{" "}
                      {version.publishedAt ? "Shared" : "Unshared"} ·{" "}
                      {version.authorName}
                    </summary>
                    <ProposalContent
                      snapshot={version.snapshot}
                      version={version.version}
                    />
                    {data.decisions
                      .filter((d) => d.revisionId === version.id)
                      .map((d) => (
                        <p key={d.id}>
                          {d.decision} by {d.ownerName} ·{" "}
                          {d.source === "owner_portal"
                            ? "Owner portal"
                            : `Recorded by ${d.recorderName}`}
                        </p>
                      ))}
                  </details>
                </li>
              ))}
            </ol>
          </section>
        </>
      )}
    </div>
  );
}
