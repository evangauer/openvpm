import RegisterForm from "./register-form";
import {
  billingEnforced,
  cloudCheckoutPriceIds,
  CLOUD_LOCATION_UNIT_PRICE_ANNUAL_USD,
  noCardTrialEnabled,
  TRIAL_DAYS,
  CLOUD_LOCATION_UNIT_PRICE_MONTHLY_USD,
} from "@/lib/billing/plans";
import { previewPercent } from "@/lib/billing/preview";
import { newSubscriptionBillingAccount } from "@/lib/billing/stripe-accounts";

// Render the same server configuration used by registration, including rollbacks.
export const dynamic = "force-dynamic";

export default async function RegisterPage() {
  const hostedBilling = billingEnforced();
  const cardRequired = hostedBilling && !noCardTrialEnabled();
  return (
    <RegisterForm
      hostedBilling={hostedBilling}
      cardRequired={cardRequired}
      trialDays={TRIAL_DAYS}
      previewPercent={previewPercent()}
      annualPriceUsd={
        cardRequired && cloudCheckoutPriceIds("year", newSubscriptionBillingAccount()).locationPriceId
          ? CLOUD_LOCATION_UNIT_PRICE_ANNUAL_USD
          : null
      }
      monthlyPriceUsd={CLOUD_LOCATION_UNIT_PRICE_MONTHLY_USD}
    />
  );
}
