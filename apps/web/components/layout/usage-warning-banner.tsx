"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { PreviewAllotments } from "./preview-allotments";
import { Gauge, X } from "lucide-react";
import { trpc } from "@/lib/trpc";

const DISMISS_PREFIX = "openvpm:usage-banner:";

function readDismissed(key: string): boolean {
  try {
    return window.localStorage.getItem(DISMISS_PREFIX + key) === "1";
  } catch {
    return false;
  }
}

function writeDismissed(key: string) {
  try {
    window.localStorage.setItem(DISMISS_PREFIX + key, "1");
  } catch {
    // Private windows can refuse storage; the banner just comes back.
  }
}

/**
 * OpenVPM Cloud only: a notice when AI actions, Scribe minutes or texting
 * reach 80% or 100% of the period's allowance or the trial cap. Dismissing it
 * hides that threshold for the rest of the period; the next threshold shows
 * again. Renders nothing on self-host.
 */
export function UsageWarningBanner() {
  const status = trpc.subscription.usageStatus.useQuery(undefined, {
    staleTime: 5 * 60_000,
    retry: false,
  });
  const notices = status.data?.notices ?? [];
  const dismissKey = status.data
    ? `${status.data.periodStart}:${notices.map((n) => `${n.unit}-${n.level}`).join(",")}`
    : "";
  const [dismissed, setDismissed] = useState(true);
  useEffect(() => {
    setDismissed(dismissKey ? readDismissed(dismissKey) : true);
  }, [dismissKey]);

  if (status.data?.preview) {
    return <details className="border-b bg-card px-4 py-2 text-sm" onToggle={event => {
      if (event.currentTarget.open) void status.refetch();
    }}>
      <summary className="cursor-pointer">{status.data.preview.ended ? "Preview ended" : "Preview allowances"}</summary>
      {!status.data.preview.ended && <PreviewAllotments remaining={status.data.preview.remaining} />}
      <p>Ask your administrator to subscribe. Monthly plans cost $0.99 for the first month, then $99/month per location. Everything you set up stays.</p>
    </details>;
  }
  if (!status.data || notices.length === 0 || dismissed) return null;
  const stopped = notices.some((notice) => notice.trial && notice.level === 100);

  return (
    <aside
      aria-label="Usage notice"
      className={
        stopped
          ? "border-b border-amber-300/70 bg-amber-50 px-4 py-3 text-amber-950 dark:border-amber-700/70 dark:bg-amber-950/50 dark:text-amber-100 sm:px-6"
          : "border-b border-sky-200/70 bg-sky-50 px-4 py-3 text-sky-950 dark:border-sky-800/70 dark:bg-sky-950/40 dark:text-sky-100 sm:px-6"
      }
    >
      <div className="mx-auto flex max-w-7xl items-start gap-3">
        <Gauge className="mt-0.5 h-5 w-5 shrink-0" aria-hidden="true" />
        <div className="min-w-0 flex-1 text-sm">
          <ul className="space-y-0.5 leading-5">
            {notices.map((notice) => (
              <li key={notice.unit}>{notice.message}</li>
            ))}
          </ul>
          {status.data.canManageBilling ? (
            <Link
              href="/settings?tab=billing"
              className="mt-1 inline-flex min-h-8 items-center font-semibold underline underline-offset-4"
            >
              See usage in Plan &amp; Billing
            </Link>
          ) : null}
        </div>
        <button
          type="button"
          onClick={() => {
            writeDismissed(dismissKey);
            setDismissed(true);
          }}
          className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-md opacity-70 hover:opacity-100"
          aria-label="Dismiss usage notice"
        >
          <X className="h-4 w-4" aria-hidden="true" />
        </button>
      </div>
    </aside>
  );
}
