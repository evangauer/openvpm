"use client";

import { useEffect, useRef } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useSession } from "next-auth/react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { trpc } from "@/lib/trpc";
import { isSafeCheckoutRedirectUrl } from "@/lib/checkout-redirect";
import { workspaceCheckoutReturn } from "@/lib/billing/checkout-return-path";
import {
  PREVIEW_LIMITS,
  PREVIEW_LABELS,
  PREVIEW_VERIFY_ADMIN,
  TRIAL_ACTION,
  type PreviewBalance,
  type PreviewResource,
} from "@/lib/billing/preview-allotments";
import type { BillingCadence } from "@/lib/billing/catalog";

export function StartFreeTrial({
  cadence = "month",
  disabled,
  resumeSetup = false,
}: {
  cadence?: BillingCadence;
  disabled?: boolean;
  resumeSetup?: boolean;
}) {
  const checkout = trpc.subscription.createCheckout.useMutation({
    onSuccess: ({ url }) => {
      if (isSafeCheckoutRedirectUrl(url)) window.location.assign(url);
      else toast.error("Checkout is unavailable. Try again in a moment.");
    },
    onError: (error) => toast.error(error.message),
  });
  return (
    <Button
      size="sm"
      disabled={disabled || checkout.isPending}
      onClick={() => {
        checkout.mutate({
          tier: "cloud",
          billingCadence: cadence,
          returnTo: resumeSetup
            ? "setup"
            : workspaceCheckoutReturn(
                window.location.pathname,
                window.location.search,
              ),
        });
      }}
    >
      {checkout.isPending ? "Opening checkout…" : "Subscribe"}
    </Button>
  );
}

export function PreviewAllotments({
  remaining,
}: {
  remaining: PreviewBalance;
}) {
  return (
    <div className="space-y-2 text-sm">
      <ul className="space-y-1">
        {(Object.keys(PREVIEW_LIMITS) as PreviewResource[]).map((resource) => (
          <li key={resource}>
            {resource === "uploadBytes"
              ? `${Number((remaining.uploadBytes / 1048576).toFixed(2))} of ${PREVIEW_LIMITS.uploadBytes / 1048576} MB of uploads left`
              : `${remaining[resource]} of ${PREVIEW_LIMITS[resource]} ${PREVIEW_LABELS[resource]} left`}
          </li>
        ))}
      </ul>
      <p className="text-xs text-muted-foreground">
        Each assistant request, Scribe draft, or transcribed audio segment uses
        one AI action.
      </p>
      <p className="text-xs text-muted-foreground">{PREVIEW_VERIFY_ADMIN}</p>
    </div>
  );
}

export function PreviewRefusalAction({ message }: { message: string | null }) {
  const { data } = useSession();
  if (!message?.endsWith(TRIAL_ACTION)) return null;
  return data?.user?.role === "admin" ? (
    <StartFreeTrial />
  ) : (
    <span>Ask your administrator to subscribe.</span>
  );
}

export function PreviewPill({
  label,
  remaining,
  refresh,
}: {
  label: string;
  remaining: PreviewBalance | null;
  refresh: () => void;
}) {
  const details = useRef<HTMLDetailsElement>(null);
  const queryClient = useQueryClient();
  useEffect(
    () =>
      queryClient.getMutationCache().subscribe((event) => {
        if (
          event.type === "updated" &&
          event.action.type === "error" &&
          event.action.error instanceof Error &&
          event.action.error.message.endsWith(TRIAL_ACTION) &&
          details.current
        ) {
          details.current.open = true;
        }
      }),
    [queryClient],
  );
  return (
    <details
      ref={details}
      data-preview-allotments
      className="relative"
      onToggle={(event) => {
        if (event.currentTarget.open) refresh();
      }}
    >
      <summary className="cursor-pointer rounded-full border px-3 py-1 text-xs font-medium">
        <span className="sm:hidden">Preview</span>
        <span className="hidden sm:inline">{label}</span>
      </summary>
      <div className="fixed right-3 z-50 mt-2 w-64 space-y-3 rounded-lg border bg-card p-4 shadow-lg sm:absolute sm:right-0">
        {remaining && <PreviewAllotments remaining={remaining} />}
        <p className="text-xs">Monthly plans cost $0.99 for the first month, then $99/month per location. Everything you set up stays.</p>
        <StartFreeTrial />
      </div>
    </details>
  );
}
