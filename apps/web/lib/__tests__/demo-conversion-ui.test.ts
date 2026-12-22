import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

describe("demo conversion bridge UI", () => {
  const login = readFileSync("components/demo/demo-login.tsx", "utf8");
  const demoAccessRoute = readFileSync("app/api/demo-access/route.ts", "utf8");
  const register = readFileSync("app/(auth)/register/register-form.tsx", "utf8");
  const layout = readFileSync("app/(dashboard)/layout.tsx", "utf8");
  const bar = readFileSync("components/demo/demo-conversion-bar.tsx", "utf8");
  const tracker = readFileSync(
    "components/demo/demo-funnel-tracker.tsx",
    "utf8",
  );

  it("instruments anonymous role selection and start-clinic CTA", () => {
    expect(login).toContain("FUNNEL_EVENTS.demoLand");
    expect(login).toContain("FUNNEL_EVENTS.demoGateViewed");
    expect(login).toContain("anonymousId: visitorId ?? getFunnelVisitorId()");
    expect(login).not.toContain(
      "trackFunnelEvent(FUNNEL_EVENTS.demoGateSubmitted)",
    );
    expect(demoAccessRoute).toContain('name: "demo_gate_submitted"');
    expect(demoAccessRoute).toContain("await recordAcceptedDemoGate");
    expect(login).toContain("FUNNEL_EVENTS.demoCtaStartClinic");
    expect(login).toContain("buildDemoLoginSignupUrl(attribution");
    expect(login).toContain("demoAttributionFromSearchParams(searchParams)");
    expect(login).toContain(
      "trackFunnelEvent(FUNNEL_EVENTS.demoLand, attribution)",
    );
    expect(login).not.toContain('source: "demo"');
    expect(login).not.toContain('type="email"');
    expect(login).not.toContain("password123");
    expect(login).not.toContain("View raw credentials");
    expect(login).toContain("DEMO_ROLE_OPTIONS");
    expect(login).toContain("role: role.id");
    expect(login).toContain("Start my clinic");
  });

  it("opens a linked tool with a known role only, and counts the picker only when it shows", () => {
    expect(login).toContain('({ id }) => id === searchParams.get("role")');
    expect(login).toContain("if (opening || gateTracked.current) return;");
    expect(login).toContain("if (linkedRole) window.location.replace(nextPath);");
    expect(login).toContain("if (session?.user.role === linkedRole.id)");
  });

  it("tracks signup land with acquisition context", () => {
    expect(register).toContain("FUNNEL_EVENTS.signupLand");
    expect(register).toContain("acquisition?.source");
    expect(register).toContain("acquisitionWithFunnelVisitorId");
    expect(register).toContain("getFunnelVisitorId()");
    expect(register).toContain("acquisition: registrationAcquisition");
  });

  it("offers account creation without profile or workflow steps", () => {
    for (const label of ["Practice name", "Work email", "Clinic country", "Password"]) {
      expect(register).toContain(`label="${label}"`);
    }
    expect(register).not.toContain("onboardingDraft:");
    expect(register).not.toContain("sessionStorage");
    expect(register).toContain("FUNNEL_EVENTS.signupAccountViewed");
    expect(register).toContain("FUNNEL_EVENTS.signupSubmitted");
    expect(register).toContain("FUNNEL_EVENTS.signupSucceeded");
  });

  it("states the price after the first month in US dollars", () => {
    expect(register).toContain(
      "After your first month, $${monthlyPriceUsd} USD/month per active location",
    );
    expect(register).toContain("${annualPriceUsd} USD today and each year");
  });

  it("mounts the demo bar and path tracker in the dashboard shell", () => {
    expect(layout).toContain("DemoConversionBar");
    expect(layout).toContain("DemoFunnelTracker");
    expect(bar).toContain("Start my clinic");
    expect(bar).toContain("buildCloudSignupUrl");
    expect(tracker).toContain("FUNNEL_EVENTS.demoToolOpened");
  });
});
