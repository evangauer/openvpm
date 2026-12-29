import { readFileSync } from "node:fs";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/trpc", () => ({
  trpc: {
    useUtils: () => ({}),
    settings: {
      updateClinicUnits: { useMutation: () => ({ isPending: false }) },
    },
  },
}));

const { ClinicUnitsSettingsCard } =
  await import("@/components/settings/clinic-units-settings");

const cardSource = readFileSync(
  "components/settings/clinic-units-settings.tsx",
  "utf8",
);
const ambulatorySource = readFileSync(
  "components/settings/ambulatory-workspace-settings.tsx",
  "utf8",
);
const pageSource = readFileSync("app/(dashboard)/settings/page.tsx", "utf8");

function selectedValues(settings: unknown): string[] {
  const markup = renderToStaticMarkup(
    React.createElement(ClinicUnitsSettingsCard, { settings }),
  );
  return (markup.match(/<option[^>]*>/g) ?? [])
    .filter((option) => option.includes("selected"))
    .map((option) => /value="([^"]*)"/.exec(option)?.[1] ?? "");
}

beforeEach(() => {
  vi.stubGlobal("React", React);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("clinic units settings", () => {
  it("shows the units the clinic is effectively using", () => {
    expect(selectedValues(null)).toEqual(["kg", "C"]);
    expect(
      selectedValues({
        ambulatoryWorkspace: {
          enabled: false,
          measurementSystem: "us_customary",
        },
      }),
    ).toEqual(["lb", "F"]);
    expect(
      selectedValues({ units: { weightEntryUnit: "oz", temperatureUnit: "C" } }),
    ).toEqual(["oz", "C"]);
  });

  it("offers every weight and temperature unit", () => {
    const markup = renderToStaticMarkup(
      React.createElement(ClinicUnitsSettingsCard, { settings: {} }),
    );
    for (const unit of ["kg", "lb", "oz", "g", "C", "F"]) {
      expect(markup).toContain(`value="${unit}"`);
    }
  });

  it("is available without the ambulatory rollout and is the only units control", () => {
    expect(pageSource).toContain(
      "<ClinicUnitsSettingsCard settings={practice.settings} />",
    );
    expect(cardSource).not.toContain("rolloutEnabled");
    expect(ambulatorySource).not.toContain("us_customary");
    expect(ambulatorySource).not.toContain("Pounds");
    // Saving the ambulatory card still sends the stored preference back.
    expect(ambulatorySource).toContain("update.mutate(current)");
  });

  it("refreshes the chart settings after a save", () => {
    expect(cardSource).toContain("utils.records.settings.invalidate()");
    expect(cardSource).toContain("utils.settings.getPractice.invalidate()");
  });
});
