"use client";
import { useState } from "react";
import Link from "next/link";
import { trpc } from "@/lib/trpc";
import { isSafeCheckoutRedirectUrl } from "@/lib/checkout-redirect";

function Setup({
  enrollmentId,
  done,
}: {
  enrollmentId: string;
  done: () => void;
}) {
  const terms = trpc.wellnessPayments.terms.useQuery({ enrollmentId });
  const [accepted, setAccepted] = useState(false);
  const setup = trpc.wellnessPayments.setup.useMutation({
    onSuccess: (result) => {
      if (isSafeCheckoutRedirectUrl(result.url))
        window.location.assign(result.url);
    },
  });
  return (
    <div className="space-y-3 rounded border p-4">
      {terms.isLoading && <p>Loading terms…</p>}
      {terms.error && <p role="alert">{terms.error.message}</p>}
      {terms.data && (
        <>
          <p>{terms.data.consent}</p>
          <label className="flex gap-3">
            <input
              type="checkbox"
              checked={accepted}
              onChange={(e) => setAccepted(e.target.checked)}
            />
            I agree to these automatic payment terms.
          </label>
          <button
            className="rounded bg-primary p-3 text-primary-foreground disabled:opacity-50"
            disabled={!accepted || setup.isPending}
            onClick={() =>
              setup.mutate({
                enrollmentId,
                consent: terms.data!.consent,
                accepted: true,
              })
            }
          >
            Continue to secure Stripe setup
          </button>
        </>
      )}
      {setup.error && <p role="alert">{setup.error.message}</p>}
      <button className="ml-3 underline" onClick={done}>
        Close
      </button>
    </div>
  );
}
export default function WellnessPaymentsPage() {
  const list = trpc.wellnessPayments.list.useQuery(undefined, {
    refetchInterval: 10000,
    retry: false,
  });
  const [selected, setSelected] = useState<string | null>(null);
  const refresh = () => {
    void list.refetch();
  };
  const disable = trpc.wellnessPayments.disable.useMutation({
    onSuccess: refresh,
  });
  const check = trpc.wellnessPayments.checkSetup.useMutation({
    onSuccess: refresh,
  });
  const recover = trpc.wellnessPayments.recover.useMutation({
    onSuccess: refresh,
  });
  if (list.error)
    return (
      <div role="alert">
        <h1>Portal access needed</h1>
        <p>
          Reopen your clinic’s portal invitation to sign in, then return to
          Wellness payments. If your invitation has expired, ask the clinic for
          a new link.
        </p>
      </div>
    );
  return (
    <div className="space-y-6">
      <Link href="/portal/invoices" className="underline">
        Invoices
      </Link>
      <h1 className="text-2xl font-semibold">Wellness payments</h1>
      <p>
        Automatic payment is optional. It starts after your card setup is verified.
        An invoice is paid only after payment is confirmed. Turning automatic
        payments off leaves your plan active.
      </p>
      {!list.data && <p>Loading…</p>}
      {list.data?.enrollments.length === 0 && (
        <p>No active wellness enrollments.</p>
      )}
      {list.data?.enrollments.map((e) => {
        const auth = list.data.authorizations.find(
          (a) => a.enrollmentId === e.id,
        );
        return (
          <section key={e.id} className="space-y-3 rounded-lg border p-5">
            <h2 className="font-semibold">{e.name}</h2>
            <p>
              Next invoice: {e.nextBillingDate}. Collection:{" "}
              {auth?.state === "active"
                ? "Automatic card payment enabled"
                : auth
                  ? "Setup pending — not yet enabled"
                  : "Manual payment"}
              .
            </p>
            {auth ? (
              <>
                <button
                  className="mr-4 underline"
                  disabled={disable.isPending}
                  onClick={() => disable.mutate({ enrollmentId: e.id })}
                >
                  Turn off automatic payments
                </button>
                {auth.state === "pending" && (
                  <button
                    className="underline"
                    disabled={check.isPending}
                    onClick={() => check.mutate({ enrollmentId: e.id })}
                  >
                    Check setup status
                  </button>
                )}
              </>
            ) : (
              list.data.enabled && (
                <button className="underline" onClick={() => setSelected(e.id)}>
                  Set up automatic card payments
                </button>
              )
            )}
            {selected === e.id && !auth && (
              <Setup enrollmentId={e.id} done={() => setSelected(null)} />
            )}
          </section>
        );
      })}
      <h2 className="text-lg font-semibold">Recent collections</h2>
      {list.data?.collections.map((c) => (
        <div className="rounded border p-4" key={c.id}>
          <p>{c.state.replaceAll("_", " ")}</p>
          {["authentication_required", "failed"].includes(c.state) && (
            <>
              <p>
                Your card needs attention. Release this attempt, then pay the
                invoice through secure Checkout.
              </p>
              <button
                disabled={recover.isPending}
                className="underline"
                onClick={() => recover.mutate({ collectionId: c.id })}
              >
                Prepare secure invoice payment
              </button>
            </>
          )}
          {c.state === "cancel_requested" && (
            <p>
              Confirming cancellation with Stripe. Please wait before paying
              another way.
            </p>
          )}
          {c.state === "cancelled" && (
            <Link className="underline" href="/portal/invoices">
              Pay outstanding invoice securely
            </Link>
          )}
          {c.state === "review_required" && (
            <p>
              The clinic needs to reconcile this attempt. Do not pay it again
              yet.
            </p>
          )}
        </div>
      ))}
      {(disable.error || check.error || recover.error) && (
        <p role="alert">
          {disable.error?.message ??
            check.error?.message ??
            recover.error?.message}
        </p>
      )}
    </div>
  );
}
