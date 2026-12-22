import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

describe("signup billing copy", () => {
  const registerSource = readFileSync("app/(auth)/register/register-form.tsx", "utf8");
  // The dormant WelcomePanel was replaced by the welcome surface; its copy
  // deck is now the customer-facing first-run voice to hold to account.
  const welcomeCopySource = readFileSync(
    "components/welcome/welcome-copy.ts",
    "utf8"
  );
  const activationChecklistSource = readFileSync(
    "components/dashboard/activation-checklist.tsx",
    "utf8"
  );
  const welcomeEmailSource = readFileSync(
    "../../packages/email/src/templates/WelcomeEmail.tsx",
    "utf8"
  );
  const readmeSource = readFileSync("../../README.md", "utf8");

  it("discloses first-month terms and distinguishes pending billing in email", () => {
    const pageSource = readFileSync("app/(auth)/register/page.tsx", "utf8");
    expect(pageSource).toContain("hostedBilling && !noCardTrialEnabled()");
    expect(registerSource).toContain("Continue to secure checkout");
    expect(registerSource).toContain("$0.99 for your first month, then $99/month per location.");
    expect(registerSource).toContain("Billing starts automatically.");
    expect(registerSource).toContain("Cancel in Settings");
    expect(welcomeEmailSource).toContain("billingRequired");
    expect(welcomeEmailSource).toContain("Complete secure Stripe checkout");
    expect(welcomeEmailSource).not.toContain("no credit card");
    expect(readmeSource).toContain("starts at secure Stripe checkout");
    expect(activationChecklistSource).toContain("Confirm billing is connected");
  });

  it("keeps the safe card-checkout path for conversion", () => {
    // Both initial signup and conversion must guard off-site redirects.
    expect(registerSource).toContain(
      'import { isSafeCheckoutRedirectUrl } from "@/lib/checkout-redirect"'
    );
    expect(registerSource).toContain(
      "if (data.checkoutUrl && !isSafeCheckoutRedirectUrl(data.checkoutUrl))"
    );
    // New signups land on their validated destination via a FULL document navigation: the
    // logo link prefetches "/" while logged out, so the router cache holds a
    // redirect to /login and router.push would bounce fresh accounts there.
    expect(registerSource).toContain("window.location.assign(nextPath)");
    expect(registerSource).toContain("safeAuthNextPath");
    expect(registerSource).not.toContain('router.push("/");');
  });

  it("signs the owner in before Stripe on both signup paths", () => {
    // Stripe returns to a page inside the app. An owner who is still signed
    // out would meet a login form right after paying.
    const builderSource = readFileSync("components/build/build-flow.tsx", "utf8");
    for (const source of [registerSource, builderSource]) {
      const signIn = source.indexOf('await signIn("credentials"');
      const checkout = source.indexOf("window.location.href = data.checkoutUrl");
      expect(signIn).toBeGreaterThan(-1);
      expect(checkout).toBeGreaterThan(signIn);
    }
  });

  it("records the workspace opening when Stripe confirms after the owner returns", () => {
    // The first attempt is refused until the trial starts. The dashboard layout
    // stays mounted when the billing page then opens the workspace, so only a
    // page change can trigger the next attempt.
    const trackerSource = readFileSync(
      "components/onboarding/activation-tracker.tsx",
      "utf8",
    );
    expect(trackerSource).toContain("openChecked.current = false;");
    expect(trackerSource).toContain("}, [isAdmin, practiceId, pathname]);");
  });
});
