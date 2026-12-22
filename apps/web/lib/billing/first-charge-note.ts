import { CLOUD_FIRST_MONTH_USD, type BillingCadence } from "./catalog";

/** What a clinic pays today, shown beside the button that opens Checkout. */
export function firstChargeNote(input: {
  /** The next monthly Checkout starts with the first-month offer. */
  firstMonthOffer: boolean;
  /** Days left in a trial that is still running; null once it has ended. */
  trialDaysLeft: number | null;
  cadence: BillingCadence;
  locationCount: number;
}): string {
  const days = input.trialDaysLeft;
  if (days !== null) {
    return `No charge today. ${days} trial day${days === 1 ? "" : "s"} remaining.`;
  }
  const firstMonth = CLOUD_FIRST_MONTH_USD * Math.max(1, input.locationCount);
  const today =
    input.cadence === "year"
      ? "Billed today and annually thereafter."
      : input.firstMonthOffer
        ? `$${firstMonth.toFixed(2)} for your first month, then automatic monthly renewal.`
        : "Billed today and monthly thereafter.";
  return `${today} Taxes and usage overages are extra.`;
}
