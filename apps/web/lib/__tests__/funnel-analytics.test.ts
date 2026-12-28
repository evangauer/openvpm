import { describe, expect, it } from "vitest";
import { acquisitionFromSearchParams } from "@/lib/acquisition";
import {
  buildClinicFitWebsiteUrl,
  buildCloudSignupUrl,
  buildDemoLoginSignupUrl,
  demoAttributionFromSearchParams,
  FUNNEL_EVENTS,
  funnelToolFromPath,
} from "@/lib/funnel-analytics";

describe("funnelToolFromPath", () => {
  it("maps primary demo surfaces to stable tool ids", () => {
    expect(funnelToolFromPath("/agent")).toBe("ask_ai");
    expect(funnelToolFromPath("/agent?q=1")).toBe("ask_ai");
    expect(funnelToolFromPath("/schedule")).toBe("day_board");
    expect(funnelToolFromPath("/whiteboard")).toBe("whiteboard");
    expect(funnelToolFromPath("/patients/abc")).toBe("patients");
    expect(funnelToolFromPath("/billing/new")).toBe("billing");
    expect(funnelToolFromPath("/")).toBe("dashboard");
  });

  it("falls back to other for unknown paths", () => {
    expect(funnelToolFromPath("/api-docs")).toBe("other");
  });
});

describe("buildCloudSignupUrl", () => {
  it("builds a relative register URL with acquisition params", () => {
    const url = buildCloudSignupUrl({ tool: "ask_ai" });
    expect(url.startsWith("/register?")).toBe(true);
    const params = new URLSearchParams(url.slice("/register?".length));
    expect(params.get("intent")).toBe("cloud");
    expect(params.get("source")).toBe("demo");
    expect(params.get("utm_source")).toBe("demo");
    expect(params.get("utm_medium")).toBe("product");
    expect(params.get("utm_campaign")).toBe("demo_ask_ai");
  });

  it("prefixes an absolute app origin when provided", () => {
    const url = buildCloudSignupUrl({
      appOrigin: "https://app.openvpm.com/",
      campaign: "demo_login",
    });
    expect(url).toBe(
      "https://app.openvpm.com/register?intent=cloud&source=demo&utm_source=demo&utm_medium=product&utm_campaign=demo_login",
    );
  });

  it("carries the anonymous visitor id into registration", () => {
    const url = buildCloudSignupUrl({
      visitorId: "123E4567-E89B-42D3-A456-426614174000",
    });
    const params = new URLSearchParams(url.slice("/register?".length));
    expect(params.get("funnel_id")).toBe(
      "123e4567-e89b-42d3-a456-426614174000",
    );
  });

  it("falls back to relative path when origin is invalid", () => {
    const url = buildCloudSignupUrl({
      appOrigin: "not a url",
      source: "demo",
    });
    expect(url.startsWith("/register?")).toBe(true);
  });
});

describe("buildClinicFitWebsiteUrl", () => {
  it("forwards validated attribution to the guide on the website", () => {
    const url = new URL(
      buildClinicFitWebsiteUrl(
        new URLSearchParams({
          source: "homepage_pricing",
          funnel_id: "123E4567-E89B-42D3-A456-426614174000",
          utm_source: "google",
          utm_medium: "cpc",
          utm_campaign: "clinic_launch-2026",
        }),
      ),
    );

    expect(`${url.origin}${url.pathname}`).toBe(
      "https://openvpm.com/clinic-fit",
    );
    expect(Object.fromEntries(url.searchParams)).toEqual({
      source: "homepage_pricing",
      utm_source: "google",
      utm_medium: "cpc",
      utm_campaign: "clinic_launch-2026",
      funnel_id: "123e4567-e89b-42d3-a456-426614174000",
    });
  });

  it("adds nothing when there is no attribution and rejects unsafe input", () => {
    expect(buildClinicFitWebsiteUrl(new URLSearchParams())).toBe(
      "https://openvpm.com/clinic-fit",
    );

    const url = buildClinicFitWebsiteUrl(
      new URLSearchParams({
        source: "doctor@example.com",
        funnel_id: "not-a-uuid",
        utm_campaign: "contains spaces",
        utm_term: "patient-name",
        email: "doctor@example.com",
        next: "https://attacker.example",
        redirect: "/dashboard",
      }),
    );

    expect(url).toBe("https://openvpm.com/clinic-fit");
  });
});

describe("FUNNEL_EVENTS", () => {
  it("keeps stable event name contracts", () => {
    expect(FUNNEL_EVENTS.demoLand).toBe("demo_land");
    expect(FUNNEL_EVENTS.demoGateViewed).toBe("demo_gate_viewed");
    expect(FUNNEL_EVENTS.demoGateSubmitted).toBe("demo_gate_submitted");
    expect(FUNNEL_EVENTS.demoRoleSelected).toBe("demo_role_selected");
    expect(FUNNEL_EVENTS.demoToolOpened).toBe("demo_tool_opened");
    expect(FUNNEL_EVENTS.demoCtaStartClinic).toBe("demo_cta_start_clinic");
    expect(FUNNEL_EVENTS.signupLand).toBe("signup_land");
    expect(FUNNEL_EVENTS.signupProfileViewed).toBe("signup_profile_viewed");
    expect(FUNNEL_EVENTS.signupProfileCompleted).toBe(
      "signup_profile_completed",
    );
    expect(FUNNEL_EVENTS.signupAccountViewed).toBe("signup_account_viewed");
    expect(FUNNEL_EVENTS.signupSubmitted).toBe("signup_submitted");
    expect(FUNNEL_EVENTS.signupSucceeded).toBe("signup_succeeded");
    expect(FUNNEL_EVENTS.onboardingModelSelected).toBe(
      "onboarding_model_selected",
    );
    expect(FUNNEL_EVENTS.onboardingGoalSelected).toBe(
      "onboarding_goal_selected",
    );
    expect(FUNNEL_EVENTS.onboardingPlanBuilt).toBe("onboarding_plan_built");
    expect(FUNNEL_EVENTS.onboardingStepViewed).toBe("onboarding_step_viewed");
    expect(FUNNEL_EVENTS.onboardingStepCompleted).toBe(
      "onboarding_step_completed",
    );
    expect(FUNNEL_EVENTS.onboardingCompleted).toBe("onboarding_completed");
    expect(FUNNEL_EVENTS.firstActionSelected).toBe("first_action_selected");
  });
});

describe("demo sign-in attribution", () => {
  it("reads source and every utm field, preferring an explicit source", () => {
    const attribution = demoAttributionFromSearchParams(
      new URLSearchParams(
        "source=newsletter&utm_source=linkedin&utm_medium=social&utm_campaign=nov_launch&utm_content=hero&utm_term=vet_pims&next=/x",
      ),
    );
    expect(attribution).toEqual({
      source: "newsletter",
      utm_source: "linkedin",
      utm_medium: "social",
      utm_campaign: "nov_launch",
      utm_content: "hero",
      utm_term: "vet_pims",
    });
  });

  it("falls back to utm_source and drops unsafe or oversized values", () => {
    expect(
      demoAttributionFromSearchParams(
        new URLSearchParams(
          `utm_source=google&utm_medium=${encodeURIComponent("cpc <script>")}&utm_campaign=${"x".repeat(81)}&email=a@b.test`,
        ),
      ),
    ).toEqual({ source: "google", utm_source: "google" });
    expect(demoAttributionFromSearchParams(new URLSearchParams(""))).toEqual(
      {},
    );
  });

  it("carries the visitor's attribution into the demo signup link", () => {
    const url = new URL(
      buildDemoLoginSignupUrl(
        {
          source: "newsletter",
          utm_source: "newsletter",
          utm_medium: "email",
          utm_campaign: "nov_digest",
        },
        {
          appOrigin: "https://app.openvpm.com",
          visitorId: "123e4567-e89b-42d3-a456-426614174000",
        },
      ),
    );
    expect(url.pathname).toBe("/register");
    expect(url.searchParams.get("source")).toBe("newsletter");
    expect(url.searchParams.get("utm_source")).toBe("newsletter");
    expect(url.searchParams.get("utm_medium")).toBe("email");
    expect(url.searchParams.get("utm_campaign")).toBe("nov_digest");
    expect(url.searchParams.get("funnel_id")).toBe(
      "123e4567-e89b-42d3-a456-426614174000",
    );
    expect(acquisitionFromSearchParams(url.searchParams)).toMatchObject({
      source: "newsletter",
      medium: "email",
      campaign: "nov_digest",
    });
  });

  it("keeps the demo defaults when the visitor arrived without attribution", () => {
    const url = new URL(buildDemoLoginSignupUrl({}), "https://app.test");
    expect(url.searchParams.get("source")).toBe("demo");
    expect(url.searchParams.get("utm_medium")).toBe("product");
    expect(url.searchParams.get("utm_campaign")).toBe("demo_login");
  });
});

it("keeps the campaign source distinct from the demo placement", () => {
  const url = new URL(buildDemoLoginSignupUrl({
    source: "clinic_day", utm_source: "google", utm_medium: "organic",
  }), "https://app.test");
  expect(acquisitionFromSearchParams(url.searchParams)).toMatchObject({
    source: "clinic_day", utmSource: "google", medium: "organic",
  });
});
