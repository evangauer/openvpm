import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  CLOUD_FIRST_MONTH_USD,
  CLOUD_MONTHLY_PRICE_USD,
} from "@/lib/billing/catalog";

describe("legal pages", () => {
  it("publishes terms and privacy with the load-bearing commitments", () => {
    const terms = readFileSync("app/legal/terms/page.tsx", "utf8");
    const privacy = readFileSync("app/legal/privacy/page.tsx", "utf8");

    expect(terms).toContain("Terms of Service");
    expect(terms).toContain("Your data belongs to you");
    expect(terms).toContain("not a veterinarian");
    expect(terms).toContain("hello@openvpm.com");
    expect(privacy).toContain("Privacy Policy");
    expect(privacy).toContain("We do not sell personal data");
    expect(privacy).toContain("row-level security");
    expect(privacy).toContain("hello@openvpm.com");
  });

  it("quotes the prices Checkout charges and who gets the first-month price", () => {
    const terms = readFileSync("app/legal/terms/page.tsx", "utf8").replace(/\s+/g, " ");

    expect(terms).toContain(
      `new to OpenVPM Cloud pays $${CLOUD_FIRST_MONTH_USD} per active location for its first month`,
    );
    expect(terms).toContain(
      `renews automatically at $${CLOUD_MONTHLY_PRICE_USD} per location per month`,
    );
    expect(terms).toContain(
      "So does a clinic whose free trial ended without a subscription.",
    );
    expect(terms).toContain(
      `already had a subscription pay $${CLOUD_MONTHLY_PRICE_USD} from the start`,
    );
  });

  it("describes the analytics, demo, Scribe, and usage statistics the code runs", () => {
    const privacy = readFileSync("app/legal/privacy/page.tsx", "utf8");

    // Web Analytics loads without a consent banner, so the policy must not
    // promise one.
    expect(privacy).not.toContain("Allow Analytics");
    expect(privacy).not.toContain("cookie banner");
    expect(privacy).toContain("Vercel Web Analytics");
    expect(privacy).toContain("Anonymous journey id");
    expect(privacy).toContain("Demo visitors");
    expect(privacy).toContain("we never store the audio");
    expect(privacy).toContain("Share anonymous usage statistics");
    expect(privacy).toContain("TELEMETRY_DISABLED=true");
    expect(privacy).toContain("docs/telemetry.md");
    for (const provider of ["Vercel", "Supabase", "Stripe", "Resend", "Telnyx", "Vertex AI"]) {
      expect(privacy).toContain(provider);
    }
  });

  it("links the terms from signup and privacy from the portal", () => {
    const register = readFileSync("app/(auth)/register/register-form.tsx", "utf8");
    const portal = readFileSync("components/portal/portal-shell.tsx", "utf8");

    expect(register).toContain('href="/legal/terms"');
    expect(register).toContain('href="/legal/privacy"');
    expect(portal).toContain('href="/legal/privacy"');
  });

  it("keeps legal pages public in the auth middleware", () => {
    const middleware = readFileSync("middleware.ts", "utf8");
    expect(middleware).toContain('"/legal",');
  });
});
