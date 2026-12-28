"use client";

import { useEffect, useRef } from "react";
import { usePathname } from "next/navigation";
import { useSession } from "next-auth/react";
import { trpc } from "@/lib/trpc";
import { FUNNEL_EVENTS, isDemoMode } from "@/lib/funnel-analytics";
import { trackFunnelEvent } from "@/lib/track-funnel-event";
import { checkoutReturnFrom } from "@/lib/checkout-return";

const WORKSPACE_OPENED_KEY = "openvpm_workspace_opened";

function readStorage(storage: () => Storage, key: string): string | null {
  try {
    return storage().getItem(key);
  } catch {
    return null;
  }
}

function writeStorage(storage: () => Storage, key: string, value: string) {
  try {
    storage().setItem(key, value);
  } catch {
    // Counting is best-effort; private modes may refuse storage.
  }
}

/**
 * Counts the steps between signup and a first booked visit that happen
 * inside the workspace: coming back from Stripe Checkout, and the first time
 * a clinic's workspace opens with access. Mount once in the dashboard layout.
 * Events carry only fixed labels, never clinic or client data.
 */
export function ActivationTracker() {
  const pathname = usePathname();
  const { data: session, status } = useSession();
  const isAdmin = status === "authenticated" && session?.user?.role === "admin";
  const practiceId = session?.user?.practiceId;
  const markWorkspaceOpened = trpc.settings.markWorkspaceOpened.useMutation();
  const markRef = useRef(markWorkspaceOpened.mutateAsync);
  markRef.current = markWorkspaceOpened.mutateAsync;
  const checkoutTracked = useRef(false);
  const openChecked = useRef(false);

  useEffect(() => {
    if (checkoutTracked.current || isDemoMode()) return;
    checkoutTracked.current = true;
    const checkoutReturn = checkoutReturnFrom(
      new URLSearchParams(window.location.search),
    );
    if (!checkoutReturn) return;
    // The billing page can forward a confirmed return to the dashboard, so
    // count each return once per tab.
    const key = `openvpm_checkout_returned:${checkoutReturn.result}:${checkoutReturn.from}`;
    if (readStorage(() => window.sessionStorage, key)) return;
    writeStorage(() => window.sessionStorage, key, "1");
    trackFunnelEvent(FUNNEL_EVENTS.checkoutReturned, {
      result: checkoutReturn.result,
      placement: checkoutReturn.from,
    });
  }, []);

  useEffect(() => {
    if (!isAdmin || !practiceId || openChecked.current || isDemoMode()) return;
    openChecked.current = true;
    const key = `${WORKSPACE_OPENED_KEY}:${practiceId}`;
    if (readStorage(() => window.localStorage, key)) return;
    markRef
      .current()
      .then((result) => {
        writeStorage(() => window.localStorage, key, "1");
        if (!result.firstOpen) return;
        trackFunnelEvent(FUNNEL_EVENTS.workspaceOpened, {
          arm: result.arm,
          model: result.model,
        });
      })
      .catch(() => {
        // Refused while the workspace is read-only: no trial or preview yet, or
        // Stripe has not confirmed Checkout. This layout stays mounted between
        // pages, so try again on the next one.
        openChecked.current = false;
      });
  }, [isAdmin, practiceId, pathname]);

  return null;
}
