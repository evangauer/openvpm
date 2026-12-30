import { readFileSync } from "node:fs";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ vitals: [] as unknown[] }));

vi.mock("@/lib/trpc", () => {
  const mutation = { useMutation: () => ({ isPending: false }) };
  return {
    trpc: {
      useUtils: () => ({}),
      vitals: {
        listByAppointment: {
          useQuery: () => ({
            data: mocks.vitals,
            error: null,
            isLoading: false,
          }),
        },
        record: mutation,
        markEnteredInError: mutation,
      },
    },
  };
});

const { EncounterVitalsCard } =
  await import("@/components/records/encounter-vitals-card");

type CardProps = Parameters<typeof EncounterVitalsCard>[0];

function render(props: Partial<CardProps>): string {
  return renderToStaticMarkup(
    React.createElement(EncounterVitalsCard, {
      patientId: "patient",
      appointmentId: "appointment",
      canRecord: true,
      canCorrect: false,
      visitStateReady: true,
      visitOpen: true,
      units: null,
      unitsLoading: false,
      onRetryUnits: () => undefined,
      ...props,
    }),
  );
}

function inputTag(markup: string, name: string): string {
  return new RegExp(`<input[^>]*name="${name}"[^>]*>`).exec(markup)?.[0] ?? "";
}

beforeEach(() => {
  vi.stubGlobal("React", React);
  mocks.vitals = [
    {
      id: "vital",
      recordedAt: "2026-06-01T12:00:00Z",
      temperatureC: "38.6",
      weightKg: "11.793",
      bodyConditionScale: 9,
    },
  ];
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("visit vitals units", () => {
  it("labels, limits, and lists measurements in the clinic units", () => {
    const markup = render({
      units: { weightEntryUnit: "lb", temperatureUnit: "F" },
    });
    expect(markup).toContain("Temp (F)");
    expect(markup).toContain("Weight (lb)");
    expect(markup).toContain("101.5 °F (38.6 °C)");
    expect(markup).toContain("26.00 lb (11.79 kg)");
    expect(inputTag(markup, "weightKg")).toContain('min="0.003"');
    expect(inputTag(markup, "temperatureC")).toContain('max="113"');
    expect(markup).not.toContain("could not be loaded");
  });

  it("supports a weight unit and temperature unit chosen separately", () => {
    const markup = render({
      units: { weightEntryUnit: "g", temperatureUnit: "C" },
    });
    expect(markup).toContain("Temp (C)");
    expect(markup).toContain("Weight (g)");
    expect(markup).toContain("38.6 °C (101.5 °F)");
    expect(markup).toContain("11793 g");
    expect(inputTag(markup, "weightKg")).toContain('step="1"');
  });

  it("offers a retry and guesses no entry unit when settings are unavailable", () => {
    const markup = render({ units: null });
    expect(markup).toContain('role="alert"');
    expect(markup).toContain("Try again");
    expect(markup).not.toMatch(/Temp \(|Weight \(/);
    expect(inputTag(markup, "weightKg")).toContain('disabled=""');
    expect(inputTag(markup, "temperatureC")).toContain('disabled=""');
    // Unrelated vitals stay usable and history says which units it is in.
    expect(inputTag(markup, "heartRateBpm")).not.toContain('disabled=""');
    expect(markup).toContain("38.6 °C (101.5 °F)");
    expect(markup).toContain("11.793 kg");
  });

  it("waits for units instead of flashing another unit", () => {
    const markup = render({ units: null, unitsLoading: true });
    expect(markup).toContain("Loading visit vitals");
    expect(markup).not.toContain("11.793 kg");
    expect(markup).not.toContain('role="alert"');
    expect(inputTag(markup, "weightKg")).toContain('disabled=""');
  });

  it("uses the same units for scheduled and field visits", () => {
    const page = readFileSync(
      "app/(dashboard)/encounters/[appointmentId]/page.tsx",
      "utf8",
    );
    const start = page.indexOf("<EncounterVitalsCard");
    const card = page.slice(start, page.indexOf("/>", start));
    const unitProps = card.slice(
      card.indexOf("units={"),
      card.indexOf("bodyConditionScale={"),
    );
    expect(unitProps).toContain("recordsSettingsQuery.error");
    expect(unitProps).toContain("recordsSettingsQuery.data?.units ?? null");
    expect(unitProps).toContain("recordsSettingsQuery.refetch()");
    expect(unitProps).not.toContain("isAmbulatoryWorkspace");
    expect(page).not.toContain("measurementSystem");
  });
});
