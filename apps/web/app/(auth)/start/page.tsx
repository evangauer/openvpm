import { Suspense } from "react";
import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { BuildFlow } from "@/components/build/build-flow";
import {
  billingEnforced,
  cloudCheckoutPriceIds,
  CLOUD_LOCATION_UNIT_PRICE_ANNUAL_USD,
  CLOUD_LOCATION_UNIT_PRICE_MONTHLY_USD,
  noCardTrialEnabled,
  TRIAL_DAYS,
} from "@/lib/billing/plans";
import { PREVIEW_HOURS, previewPercent } from "@/lib/billing/preview";
import { previewAllotmentsEnabled } from "@/lib/billing/preview-allotments";
import { builderPercent } from "@/lib/build/catalog";
import { clinicLookupEnabled } from "@/lib/build/clinic-lookup";
import { newSubscriptionBillingAccount } from "@/lib/billing/stripe-accounts";
import { acquisitionFromSearchParams } from "@/lib/acquisition";
import { opensClinicBuilder, pageSearchParams } from "@/lib/registration-entry";

export const metadata: Metadata = {
  title: "Build your clinic - OpenVPM",
  description:
    "See a day at your clinic on OpenVPM, in your name and colors, before you start your free trial.",
};

// Reads hosted billing configuration at request time, like registration.
export const dynamic = "force-dynamic";

/**
 * "Build your clinic": the hosted, card-gated signup walkthrough. Self-hosted
 * deployments have no card gate, so they keep the standard registration.
 */
export default async function StartPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  if (!billingEnforced()) redirect("/register");
  const cardRequired = !noCardTrialEnabled();
  const params = pageSearchParams(await searchParams);
  if (
    !opensClinicBuilder({
      cardRequired,
      builderPercent: builderPercent(),
      funnelId: acquisitionFromSearchParams(params)?.funnelId,
      resuming: Boolean(params.get("resume")),
    })
  ) {
    const query = params.toString();
    redirect(query ? `/register?${query}` : "/register");
  }
  // Offer annual only when its Stripe price is configured for new signups.
  const annualAvailable = Boolean(
    cloudCheckoutPriceIds("year", newSubscriptionBillingAccount())
      .locationPriceId,
  );
  return (
    <Suspense fallback={null}>
      <BuildFlow
        trialDays={TRIAL_DAYS}
        monthlyPriceUsd={CLOUD_LOCATION_UNIT_PRICE_MONTHLY_USD}
        annualPriceUsd={
          annualAvailable ? CLOUD_LOCATION_UNIT_PRICE_ANNUAL_USD : null
        }
        clinicLookup={clinicLookupEnabled()}
        cardRequired={cardRequired}
        previewPercent={cardRequired ? previewPercent() : 0}
        previewHours={PREVIEW_HOURS}
        previewTools={previewAllotmentsEnabled()}
      />
    </Suspense>
  );
}
