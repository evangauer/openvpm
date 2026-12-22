import type Stripe from "stripe";

export const COLLECTION_BATCH_SIZE = 20;
export const CREATE_REPLAY_WINDOW_MS = 23 * 60 * 60 * 1000;
export const COLLECTION_HOLD_STATES = [
  "queued",
  "pending",
  "authentication_required",
  "failed",
  "cancel_requested",
  "review_required",
] as const;
export function canReplayCreate(startedAt: Date, now = new Date()) {
  return now.getTime() - startedAt.getTime() < CREATE_REPLAY_WINDOW_MS;
}
export function collectionStatus(intent: Pick<Stripe.PaymentIntent, "status"> & { last_payment_error?: { code?: string } | null }) {
  switch (intent.status) {
    case "succeeded":
      return "succeeded" as const;
    case "canceled":
      return "cancelled" as const;
    case "requires_action":
      return "authentication_required" as const;
    case "requires_payment_method":
      return intent.last_payment_error?.code === "authentication_required"
        ? "authentication_required" as const
        : "failed" as const;
    default:
      return "pending" as const;
  }
}
export function wellnessConsent(
  name: string,
  amount: number,
  currency: string,
  interval: string,
) {
  return `I authorize this clinic to save my card with Stripe and automatically charge ${currency.toUpperCase()} ${(amount / 100).toFixed(2)} ${interval === "annual" ? "annually" : "monthly"} for ${name}, including current tax, starting with the next invoice generated after setup. Existing invoices and periods before today are excluded. If the amount or frequency changes, I must authorize again. I can turn off automatic payments in the portal or ask the clinic. This stops future collections, does not cancel my plan or erase amounts owed, and cannot reverse a payment already submitted. v1`;
}
