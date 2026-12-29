import type { BeforeSend } from "@vercel/analytics";

const CAPABILITY_PATH_PATTERN =
  /^\/(?:accept-invite|capture|community|newsletter\/confirm|portal|reset-password|scribe-capture|sign|treatment-plan|verify-email)(?:\/|$)/;

/** Says where a visitor came from. */
const CAMPAIGN_PARAM_PATTERN =
  /^(?:intent|source|utm_(?:campaign|content|medium|source|term))$/;

/**
 * Exclude voluntary check-ins, the client portal and URLs that carry
 * credentials. Drop every analytics event emitted while a visitor is on one of
 * those pages so the raw token never leaves the browser. Other pages are
 * counted without the rest of their address: it can hold the token from an
 * email link, or the name of a client or patient.
 */
export const filterVercelAnalyticsEvent: BeforeSend = (event) => {
  try {
    const url = new URL(event.url, "https://analytics.invalid");
    if (CAPABILITY_PATH_PATTERN.test(url.pathname)) return null;

    const otherParams = [...url.searchParams.keys()].filter(
      (name) => !CAMPAIGN_PARAM_PATTERN.test(name),
    );
    if (otherParams.length === 0 && !url.hash) return event;
    for (const name of otherParams) url.searchParams.delete(name);
    url.hash = "";
    return { ...event, url: url.href };
  } catch {
    // An unparseable URL is not useful analytics and may contain a credential.
    return null;
  }
};
