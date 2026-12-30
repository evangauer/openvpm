import { readFileSync } from "node:fs";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WeightTrendChart } from "@/components/patients/patient-trend-charts";
import { WEIGHT_UNITS, weightEntryText } from "@/lib/clinic-units";

const data = [
  { date: "2026-06-01", dateLabel: "Jun 1", weightKg: 11.793 },
  { date: "2026-06-03", dateLabel: "Jun 3", weightKg: 12.247 },
];

beforeEach(() => {
  vi.stubGlobal("React", React);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("patient trend chart units", () => {
  it.each([
    ["kg", "11.793 kg to 12.247 kg"],
    ["lb", "26 lb to 27 lb"],
    ["g", "11793 g to 12247 g"],
  ] as const)("summarizes the weight trend in %s", (unit, expected) => {
    expect(
      renderToStaticMarkup(
        React.createElement(WeightTrendChart, { data, unit }),
      ),
    ).toContain(expected);
  });

  it.each([
    ["oz", 0.101, 0.102, "3.56 oz to 3.6 oz"],
    ["lb", 11.793, 11.794, "26 lb to 26.001 lb"],
    ["g", 0.101, 0.102, "101 g to 102 g"],
    ["kg", 0.101, 0.102, "0.101 kg to 0.102 kg"],
  ] as const)(
    "keeps a one-gram change visible in %s",
    (unit, first, second, expected) => {
      const change = [
        { ...data[0]!, weightKg: first },
        { ...data[1]!, weightKg: second },
      ];
      expect(
        renderToStaticMarkup(
          React.createElement(WeightTrendChart, { data: change, unit }),
        ),
      ).toContain(expected);
    },
  );

  it("includes the paired range and preserves one-gram differences", () => {
    const markup = renderToStaticMarkup(
      React.createElement(WeightTrendChart, {
        unit: "lb",
        data: [data[0]!, { ...data[1]!, weightKg: 11.794 }],
      }),
    );
    expect(markup).toContain("26 lb to 26.001 lb");
    expect(markup).toContain("11.793 kg to 11.794 kg");
  });

  it("gives neighboring stored grams different plotted values", () => {
    for (const unit of WEIGHT_UNITS) {
      for (const startGrams of [1, 90, 11_700, 725_700, 99_999_700]) {
        const values = Array.from({ length: 300 }, (_, index) =>
          Number(weightEntryText((startGrams + index) / 1000, unit)),
        );
        expect(new Set(values).size).toBe(values.length);
      }
    }
  });

  it("plots converted values under the matching unit name", () => {
    const source = readFileSync(
      "components/patients/patient-trend-charts.tsx",
      "utf8",
    );
    expect(source).toContain(
      "weight: Number(weightEntryText(point.weightKg, unit))",
    );
    expect(source).toContain('dataKey="weight"');
    expect(source).toContain("name={`Weight ${unit}`}");
    expect(source).toContain('dataKey="temperature"');
    expect(source).toContain("name={`Temp ${temperatureUnit}`}");
    expect(source).toContain("temperatureInUnit(point.temperatureC");
    expect(source).toContain("entry.payload?.dual ?? entry.value");
  });
});
