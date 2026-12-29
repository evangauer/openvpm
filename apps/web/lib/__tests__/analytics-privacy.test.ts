import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { filterVercelAnalyticsEvent } from "../analytics-privacy";

describe("Vercel Analytics capability privacy", () => {
  it.each([
    "https://app.openvpm.com/community",
    "https://app.openvpm.com/newsletter/confirm#token=private-token",
    "https://app.openvpm.com/capture/raw-secret-token",
    "https://app.openvpm.com/capture/raw-secret-token?source=qr",
    "https://app.openvpm.com/sign/raw-secret-token",
    "https://app.openvpm.com/treatment-plan/raw-secret-token",
    "/capture/raw-secret-token",
    "https://app.openvpm.com/scribe-capture/raw-secret-token",
    "/scribe-capture/raw-secret-token",
    "/sign/raw-secret-token",
    "/treatment-plan/raw-secret-token",
    "https://app.openvpm.com/reset-password?token=raw-secret-token",
    "https://app.openvpm.com/accept-invite?token=raw-secret-token",
    "https://app.openvpm.com/verify-email?token=raw-secret-token",
    "https://app.openvpm.com/portal/raw-secret-token/invoices",
    "https://app.openvpm.com/portal/access/raw-secret-token",
  ])("drops capability-page events before they are sent: %s", (url) => {
    expect(filterVercelAnalyticsEvent({ type: "pageview", url })).toBeNull();
    expect(filterVercelAnalyticsEvent({ type: "event", url })).toBeNull();
  });

  it("leaves ordinary analytics events unchanged", () => {
    for (const url of [
      "https://app.openvpm.com/patients",
      "https://app.openvpm.com/register?intent=cloud&source=demo&utm_source=demo&utm_medium=product&utm_campaign=demo_cta",
    ]) {
      const event = { type: "pageview" as const, url };
      expect(filterVercelAnalyticsEvent(event)).toBe(event);
    }
  });

  it.each([
    ["/email-preferences?token=raw-secret-token", "/email-preferences"],
    ["/feedback/nps?token=raw-secret-token&score=9", "/feedback/nps"],
    ["/feedback/stop-reason?token=raw-secret-token", "/feedback/stop-reason"],
    ["/start?resume=raw-secret-token&source=nav", "/start?source=nav"],
    ["/patients/new?clientId=1&clientName=Pat%20Sample", "/patients/new"],
    ["/schedule?patient=Biscuit", "/schedule"],
    ["/records?patientId=1&tab=labResults#lab-result-2", "/records"],
  ])("counts the page without tokens and names: %s", (address, sent) => {
    const event = {
      type: "event" as const,
      url: `https://app.openvpm.com${address}`,
      payload: { name: "signup_land" },
    };
    expect(filterVercelAnalyticsEvent(event)).toEqual({
      ...event,
      url: `https://app.openvpm.com${sent}`,
    });
  });

  it("wires the privacy filter into the only Vercel Analytics component", () => {
    const source = readFileSync("lib/providers.tsx", "utf8");
    expect(source).toContain(
      "<Analytics beforeSend={filterVercelAnalyticsEvent} />",
    );
  });
});
