import { CLOUD_FIRST_MONTH_USD, type BillingCadence } from "./catalog";

const EXTRAS = "Taxes and usage overages are extra.";

/** "$0.99" for one location, "$2.97" for three. */
export function firstMonthPrice(locationCount: number): string {
  return `$${(CLOUD_FIRST_MONTH_USD * Math.max(1, locationCount)).toFixed(2)}`;
}

/** What a clinic pays first, shown beside the button that opens Checkout. */
export function firstCharge(input: {
  /** The next monthly Checkout starts with the first-month offer. */
  firstMonthOffer: boolean;
  /** Days left in a trial that is still running; null once it has ended. */
  trialDaysLeft: number | null;
  cadence: BillingCadence;
  locationCount: number;
  /** The regular prices, for every location together. */
  monthlyUsd: number;
  annualUsd: number;
}): { amount: string; note: string } {
  const yearly = input.cadence === "year";
  const amount = yearly
    ? `$${input.annualUsd} billed once per year`
    : `$${input.monthlyUsd} billed monthly`;
  const days = input.trialDaysLeft;
  if (days !== null) {
    return {
      amount,
      note: `No charge today. ${days} trial day${days === 1 ? "" : "s"} remaining.`,
    };
  }
  if (yearly) {
    return { amount, note: `Billed today and annually thereafter. ${EXTRAS}` };
  }
  if (input.firstMonthOffer) {
    return {
      amount: `${firstMonthPrice(input.locationCount)} for your first month`,
      note: `Then $${input.monthlyUsd} a month, renewed automatically until you cancel. ${EXTRAS}`,
    };
  }
  return { amount, note: `Billed today and monthly thereafter. ${EXTRAS}` };
}
