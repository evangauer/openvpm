"use client";

import { useEffect } from "react";
import { StartFreeTrial } from "@/components/layout/preview-allotments";
import Link from "next/link";
import { CalendarPlus, CreditCard, UserPlus } from "lucide-react";
import { FirstDayRecommendations } from "@/components/onboarding/first-day-recommendations";
import { trpc } from "@/lib/trpc";
import { TRIAL_DAYS } from "@/lib/billing/plans";
import type { JourneyState, StepHandle } from "../journey-types";

/**
 * Closing step: turn setup momentum into the first real clinic action. The
 * overlay completes guided setup and routes to the action named here. A clinic
 * still in its preview goes to the same first real visit; starting the trial
 * is offered alongside it rather than in its place.
 */
export function AllSetStep({
  register,
  state,
}: {
  register: (h: StepHandle) => void;
  state: JourneyState;
}) {
  const hasImportedData = state.hasImportedData;
  const subscription = trpc.subscription.get.useQuery(undefined, {
    retry: false,
  });
  const inPreview = subscription.data?.previewActive === true;

  useEffect(() => {
    register({
      continueLabel: hasImportedData
        ? "Book the first appointment"
        : "Add the first real client",
      onContinue: async () => true,
    });
  }, [hasImportedData, register]);

  const Icon = hasImportedData ? CalendarPlus : UserPlus;

  return (
    <div className="space-y-7">
      {inPreview ? (
        <div className="flex items-start gap-3 rounded-xl border border-primary/20 bg-primary/5 p-4">
          <span className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl bg-primary/10 text-primary">
            <CreditCard className="h-5 w-5" />
          </span>
          <div className="max-w-3xl text-sm leading-6 text-slate-700">
            <p className="font-medium text-slate-900">
              Your clinic is open in preview, with no card on file.
            </p>
            <p className="mt-1">
              {subscription.data?.previewRemaining ? "Use AI, send visit forms and client emails, and upload patient files during your preview. Your trial keeps your setup and records. No charge today." : `Your preview lets you add real clients and book real visits. Start your ${TRIAL_DAYS}-day free trial to email and text clients, use the AI assistant, and invite your team. No charge until the trial ends, and everything you set up stays.`}
            </p>
            {subscription.data?.previewRemaining ? <StartFreeTrial resumeSetup /> : <Link
              href="/settings?tab=billing&from=setup"
              className="mt-2 inline-flex min-h-10 items-center text-sm font-semibold text-primary underline-offset-4 hover:underline"
            >
              Start my free trial now
            </Link>}
          </div>
        </div>
      ) : null}

      <div className="flex items-center gap-3">
        <span className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl bg-primary/10 text-primary">
          <Icon className="h-5 w-5" />
        </span>
        <p className="max-w-3xl text-sm leading-6 text-slate-600">
          {hasImportedData
            ? "Your reviewed records are saved. Start with one real appointment, then decide what deserves a larger rollout."
            : "Your clinic basics are saved. Start with one real client and visit while your current PIMS stays safely in place."}
        </p>
      </div>

      <FirstDayRecommendations hasImportedData={hasImportedData} />
    </div>
  );
}
