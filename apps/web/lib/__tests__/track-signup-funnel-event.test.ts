import { afterEach, describe, expect, it, vi } from "vitest";
import { track } from "@vercel/analytics";
import { FUNNEL_EVENTS } from "@/lib/funnel-analytics";
import { trackSignupFunnelEvent } from "@/lib/track-funnel-event";

vi.mock("@vercel/analytics", () => ({ track: vi.fn() }));

const visitorId = "123e4567-e89b-42d3-a456-426614174000";

function capture(url: URL) {
  vi.stubGlobal("window", { location: url });
  const post = vi.fn<typeof fetch>().mockResolvedValue(new Response());
  vi.stubGlobal("fetch", post);
  return post;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe("trial signup event attribution", () => {
  it.each([
    ["/start", FUNNEL_EVENTS.buildSceneViewed, { scene: "welcome" }],
    ["/start", FUNNEL_EVENTS.buildChapterViewed, { chapter: "visit" }],
    ["/start", FUNNEL_EVENTS.buildGateSubmitted, { services: 3 }],
    ["/register", FUNNEL_EVENTS.signupSucceeded, { step: "account" }],
  ] as const)("records one %s %s with the registration placement", (path, name, props) => {
    const url = new URL(path, "https://app.openvpm.com");
    url.search = new URLSearchParams({
      source: "homepage_hero",
      utm_source: "search",
      utm_medium: "website",
      utm_campaign: "homepage",
      funnel_id: visitorId,
      resume: "private-resume-token",
      email: "private@example.com",
    }).toString();
    const post = capture(url);

    trackSignupFunnelEvent(name, props);

    const expectedProps = {
      ...props, source: "homepage_hero", utm_source: "search", campaign: "homepage", utm_medium: "website",
    };
    expect(track).toHaveBeenCalledExactlyOnceWith(name, expectedProps);
    expect(post).toHaveBeenCalledTimes(1);
    const body = JSON.parse(String(post.mock.calls[0]?.[1]?.body));
    expect(body).toEqual({
      eventId: expect.any(String), anonymousId: visitorId,
      name, source: "homepage_hero", path, props: expectedProps,
    });
  });

  it("drops invalid attribution and never sends the raw query string", () => {
    const url = new URL("https://app.openvpm.com/start");
    url.search = "source=user%40example.com&utm_campaign=" + "x".repeat(81);
    const post = capture(url);
    trackSignupFunnelEvent(FUNNEL_EVENTS.signupLand, { intent: "cloud" });

    expect(track).toHaveBeenCalledExactlyOnceWith("signup_land", { intent: "cloud" });
    const body = JSON.parse(String(post.mock.calls[0]?.[1]?.body));
    expect(body.path).toBe("/start");
    expect(body).not.toHaveProperty("source");
    expect(body.props).toEqual({ intent: "cloud" });
  });
});
