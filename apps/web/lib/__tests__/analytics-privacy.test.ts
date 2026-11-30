import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { filterVercelAnalyticsEvent } from "../analytics-privacy";

describe("Vercel Analytics capability privacy", () => {
  it.each([
    "/portal",
    "/portal/access/raw-secret-token?clinic=private-context",
    "/portal/help?clinic=private-context",
    "/portal/legacy-secret-token/messages",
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
  ])("drops capability-page events before they are sent: %s", (url) => {
    expect(filterVercelAnalyticsEvent({ type: "pageview", url })).toBeNull();
    expect(filterVercelAnalyticsEvent({ type: "event", url })).toBeNull();
  });

  it("leaves ordinary analytics events unchanged", () => {
    const event = {
      type: "pageview" as const,
      url: "https://app.openvpm.com/patients",
    };
    expect(filterVercelAnalyticsEvent(event)).toBe(event);
  });

  it("wires the privacy filter into the only Vercel Analytics component", () => {
    const source = readFileSync("lib/providers.tsx", "utf8");
    expect(source).toContain(
      "<Analytics beforeSend={filterVercelAnalyticsEvent} />",
    );
  });
});
