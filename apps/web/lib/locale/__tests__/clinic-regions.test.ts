import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  explicitJurisdictionState,
  hasExplicitPracticeJurisdiction,
  isClinicRegionCode,
} from "../clinic-regions";

describe("clinic jurisdiction evidence", () => {
  it("does not treat a database country default as an explicit choice", () => {
    expect(hasExplicitPracticeJurisdiction({}, "US")).toBe(false);
    expect(
      hasExplicitPracticeJurisdiction(
        {
          onboardingState: {
            jurisdictionCountry: "CA",
            jurisdictionSelectedAt: "2026-08-11T12:00:00.000Z",
          },
        },
        "US",
      ),
    ).toBe(false);
  });

  it("requires a nonblank timestamp and a country marker matching the row", () => {
    const onboardingState = explicitJurisdictionState(
      "IE",
      "registration",
      "2026-08-11T12:00:00.000Z",
    );
    expect(hasExplicitPracticeJurisdiction({ onboardingState }, "IE")).toBe(
      true,
    );
    expect(
      hasExplicitPracticeJurisdiction(
        { onboardingState: { ...onboardingState, jurisdictionSelectedAt: "" } },
        "IE",
      ),
    ).toBe(false);
    expect(isClinicRegionCode("AU")).toBe(true);
    expect(isClinicRegionCode("ZZ")).toBe(false);
  });

  it("keeps registration low-friction while blocking silent jurisdiction defaults", () => {
    const source = readFileSync("app/(auth)/register/register-form.tsx", "utf8");
    const settingsSource = readFileSync(
      "app/(dashboard)/settings/page.tsx",
      "utf8",
    );
    expect(source).toContain('label="Clinic country"');
    expect(source).toContain(
      '<option value="">Choose your clinic country</option>',
    );
    expect(source).toContain('country !== ""');
    expect(source).toContain('country !== "OTHER"');
    expect(source).toContain("supported design-partner rollout");
    expect(settingsSource).toContain("practice.jurisdictionConfirmed &&");
    expect(settingsSource).toContain('country: ClinicRegionCode | ""');
    expect(settingsSource).toContain(
      "if (!isClinicRegionCode(current.country)) return",
    );
  });

  it("shows the sample-data notice for non-US countries in the clinic builder signup", () => {
    // The builder signup offers every clinic region, so it must carry the
    // same rollout disclosure as standard registration.
    const builderSource = readFileSync("components/build/build-flow.tsx", "utf8");
    expect(builderSource).toContain("CLINIC_REGION_OPTIONS.map");
    expect(builderSource).toContain('country && country !== "US" && country !== "OTHER" ?');
    expect(builderSource).toContain("supported design-partner rollout");
    expect(builderSource).toContain("Explore with sample data only");
  });

  it("gives clinics in other countries a choice and a next step in both signups", () => {
    const note = readFileSync(
      "components/onboarding/unlisted-country-note.tsx",
      "utf8",
    );
    expect(note).toContain("https://demo.openvpm.com");
    expect(note).toContain("https://github.com/evangauer/openvpm");

    for (const path of [
      "app/(auth)/register/register-form.tsx",
      "components/build/build-flow.tsx",
    ]) {
      const source = readFileSync(path, "utf8");
      expect(source).toMatch(/<option value="OTHER"[^>]*>\s*Another country\s*<\/option>/);
      expect(source).toMatch(/country === "OTHER" \? \(?\s*<UnlistedCountryNote/);
      // Choosing it explains the limit; it never registers a clinic.
      expect(source).toMatch(
        /country === "OTHER"\)[\s\S]{0,40}Hosted workspaces are not available in your country yet\./,
      );
    }
  });
});
