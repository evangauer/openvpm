"use client";
import { trpc } from "@/lib/trpc";
export function WellnessPaymentStatus({
  clientId,
  canManage,
}: {
  clientId: string;
  canManage: boolean;
}) {
  const status = trpc.wellnessPayments.staffList.useQuery({ clientId });
  const disable = trpc.wellnessPayments.staffDisable.useMutation({
    onSuccess: () => {
      void status.refetch();
    },
  });
  return (
    <section className="space-y-3 rounded-lg border p-4">
      <h3 className="font-semibold">Automatic wellness payments</h3>
      <p className="text-sm text-muted-foreground">
        Clients opt in under Wellness payments in their portal invitation.
        Saving a plan or generating an invoice does not charge a card. No
        authorization means manual payment.
      </p>
      {status.error && (
        <p role="alert">Unable to load automatic payment status.</p>
      )}
      {status.data?.authorizations.map((a) => (
        <div key={a.enrollmentId} className="flex justify-between gap-4">
          <span>
            {a.state === "active"
              ? "Automatic card collection enabled"
              : "Client setup pending"}
          </span>
          {canManage && (
            <button
              disabled={disable.isPending}
              className="underline"
              onClick={() => disable.mutate({ enrollmentId: a.enrollmentId })}
            >
              Turn off
            </button>
          )}
        </div>
      ))}
      {status.data?.collections.map((c) => (
        <p key={c.id}>
          <a className="underline" href={`/billing?expand=${c.invoiceId}`}>
            Invoice
          </a>
          : {c.state.replaceAll("_", " ")}
          {c.state === "review_required"
            ? " — reconcile in Stripe before releasing the reservation"
            : ""}
        </p>
      ))}
      {disable.error && <p role="alert">{disable.error.message}</p>}
    </section>
  );
}
