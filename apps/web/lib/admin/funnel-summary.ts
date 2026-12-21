import type { ActivationFunnel } from "./activation-funnel";
import type { JourneyFunnelTotals } from "./journey-funnel";

/** Conversion rates here are often well under 1%, so whole percents hide them. */
export function formatFunnelRate(rate: number): string {
  if (rate > 0 && rate < 0.0001) return "<0.01%";
  return `${Number((rate * 100).toFixed(2))}%`;
}

/**
 * The two ways to sign up and where visitors came from, one labeled line each.
 * Shared by the platform admin page and the weekly digest.
 */
export function signupPaths(t: JourneyFunnelTotals) {
  return [
    [
      "Clinic builder",
      `${t.buildLand} arrived · ${t.buildWelcome} welcome · ${t.buildBrand} customization · ${t.buildStory} clinic walkthrough · ${t.buildGate} account form · ${t.buildSubmitted} submitted · ${t.buildRegistered} registered`,
    ],
    [
      "Standard signup",
      `${t.registerLand} arrived · ${t.signupProfileViewed} started a plan · ${t.signupProfileCompleted} built a plan · ${t.signupAccountViewed} account form · ${t.registerSubmitted} submitted · ${t.registerRegistered} registered`,
    ],
    [
      "Either path",
      `${t.signupSubmitted} submitted an account form · ${t.submittedAndRegistered} of them registered`,
    ],
    [
      "Organic search first touch",
      `${t.organicEntry} tagged · ${t.organicRegistrations} registered · ${t.organicActivations} activated`,
    ],
    [
      "AI assistant first touch",
      `${t.aiEntry} tagged · ${t.aiRegistrations} registered · ${t.aiActivations} activated`,
    ],
  ] as const;
}

/** Where registered clinics are, by the last step there is a record of. */
export function activationProgress({ totals, stalls }: ActivationFunnel) {
  return `No record of using their workspace: ${totals.signups - totals.reachedWorkspace} (${stalls.beforeWorkspaceWithCard} with a verified payment method, ${stalls.beforeWorkspaceNoCard} without). Reached it, no real client: ${stalls.workspaceNoClient}. Real client, no appointment: ${stalls.clientNoAppointment}. Both, but no activation milestone: ${stalls.pendingActivation}.`;
}

/** What each clinic step means and what its rate is measured from. */
export const CLINIC_FUNNEL_DEFINITIONS =
  "Reached workspace = the clinic opened its workspace, finished setup, or added a real client or visit; registering alone does not count. Activated = added a real client and booked a real visit. First visit done = completed the clinical and billing closeout. Payment method = signed subscription Checkout completion with collection required. First positive payment = signed positive subscription invoice payment. Rates are measured from signups, except first positive payment, which is measured from clinics with a payment method. Currently active is current billing state, not a historical milestone.";
