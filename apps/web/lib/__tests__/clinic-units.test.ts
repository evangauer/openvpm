import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  WEIGHT_UNITS,
  changedClinicUnits,
  clinicUnits,
  formatTemperature,
  formatWeight,
  nextEntryUnits,
  temperatureEntryBounds,
  temperatureInputToCelsius,
  weightEntryBounds,
  weightEntryHint,
  weightEntryText,
  weightInputToKilograms,
  type ClinicUnits,
  type EntryUnits,
  type WeightUnit,
} from "../clinic-units";
import {
  PATIENT_WEIGHT_MAX_KG,
  PATIENT_WEIGHT_MIN_KG,
  isPatientWeightInputValid,
} from "../records/patient-weight-policy";
import {
  VITALS_WEIGHT_MAX_KG,
  VITALS_WEIGHT_MIN_KG,
  isVitalsOptionalTemperatureInputValid,
  isVitalsOptionalWeightInputValid,
} from "../records/vitals-policy";

const METRIC: ClinicUnits = { weightEntryUnit: "kg", temperatureUnit: "C" };
const US: ClinicUnits = { weightEntryUnit: "lb", temperatureUnit: "F" };

function vitalsKg(value: string, unit: WeightUnit): string {
  return weightInputToKilograms(
    value,
    unit,
    VITALS_WEIGHT_MIN_KG,
    VITALS_WEIGHT_MAX_KG,
  );
}

function chartKg(value: string, unit: WeightUnit): string {
  return weightInputToKilograms(
    value,
    unit,
    PATIENT_WEIGHT_MIN_KG,
    PATIENT_WEIGHT_MAX_KG,
  );
}

describe("clinic unit settings", () => {
  it("defaults to kg and C when nothing usable is stored", () => {
    for (const settings of [undefined, null, {}, [], "lb", { units: null }]) {
      expect(clinicUnits(settings)).toEqual(METRIC);
    }
  });

  it("reads the older US preference even when the workspace is off", () => {
    for (const enabled of [true, false]) {
      expect(
        clinicUnits({
          ambulatoryWorkspace: { enabled, measurementSystem: "us_customary" },
        }),
      ).toEqual(US);
    }
  });

  it("lets every saved weight and temperature pairing win over the older preference", () => {
    for (const weightEntryUnit of WEIGHT_UNITS) {
      for (const temperatureUnit of ["C", "F"] as const) {
        expect(
          clinicUnits({
            units: { weightEntryUnit, temperatureUnit, dualDisplay: true },
            ambulatoryWorkspace: { measurementSystem: "us_customary" },
          }),
        ).toEqual({ weightEntryUnit, temperatureUnit });
      }
    }
  });

  it("falls back per choice when one stored value is malformed", () => {
    const ambulatoryWorkspace = { measurementSystem: "us_customary" };
    expect(
      clinicUnits({
        units: { weightEntryUnit: "stone", temperatureUnit: "C" },
        ambulatoryWorkspace,
      }),
    ).toEqual({ weightEntryUnit: "lb", temperatureUnit: "C" });
    expect(clinicUnits({ units: "lb/F", ambulatoryWorkspace })).toEqual(US);
    expect(
      clinicUnits({ units: { weightEntryUnit: "g", temperatureUnit: 1 } }),
    ).toEqual({ weightEntryUnit: "g", temperatureUnit: "C" });
  });
});

describe("weight entry", () => {
  it("converts each unit to stored kilograms", () => {
    expect(vitalsKg("11.793", "kg")).toBe("11.793");
    expect(vitalsKg("26", "lb")).toBe("11.793");
    expect(vitalsKg("5.5", "oz")).toBe("0.156");
    expect(vitalsKg("850", "g")).toBe("0.85");
    expect(vitalsKg(" ", "lb")).toBe("");
  });

  it("checks the limits before rounding to the stored scale", () => {
    // Both would round to an allowed 0.001 kg and 10,000 kg.
    expect(vitalsKg("0.002", "lb")).toBe("NaN");
    expect(vitalsKg("22046.227", "lb")).toBe("NaN");
    expect(isVitalsOptionalWeightInputValid("NaN")).toBe(false);
    expect(isPatientWeightInputValid("NaN")).toBe(false);
    expect(vitalsKg("0.003", "lb")).toBe("0.001");
    expect(vitalsKg("22046.226", "lb")).toBe("10000");
  });

  it("keeps the separate chart and vitals maximums", () => {
    expect(chartKg("22046.227", "lb")).toBe("10000");
    expect(chartKg("10000001", "g")).toBe("10000.001");
    expect(vitalsKg("10000001", "g")).toBe("NaN");
    expect(chartKg("100000000", "g")).toBe("NaN");
  });

  it("never lets an unusable entry pass as kilograms", () => {
    for (const value of ["1.234", "0.04", "-1", "1e2", "abc", "."]) {
      expect(isVitalsOptionalWeightInputValid(vitalsKg(value, "oz"))).toBe(
        false,
      );
    }
    expect(vitalsKg("1.5", "g")).toBe("NaN");
    expect(vitalsKg("26.0001", "lb")).toBe("NaN");
    expect(vitalsKg(".5", "lb")).toBe("0.227");
  });

  it("offers limits and steps whose ends are accepted and whose neighbors are not", () => {
    expect(
      weightEntryBounds("lb", VITALS_WEIGHT_MIN_KG, VITALS_WEIGHT_MAX_KG),
    ).toEqual({ min: 0.003, max: 22046.226, step: 0.001 });
    expect(
      weightEntryBounds("oz", VITALS_WEIGHT_MIN_KG, VITALS_WEIGHT_MAX_KG),
    ).toEqual({ min: 0.1, max: 352739.6, step: 0.1 });

    const decimals = { kg: 3, lb: 3, oz: 1, g: 0 };
    for (const unit of WEIGHT_UNITS) {
      for (const [maxKg, convert, isValid] of [
        [VITALS_WEIGHT_MAX_KG, vitalsKg, isVitalsOptionalWeightInputValid],
        [PATIENT_WEIGHT_MAX_KG, chartKg, isPatientWeightInputValid],
      ] as const) {
        const { min, max, step } = weightEntryBounds(unit, 0.001, maxKg);
        const accepts = (value: number) =>
          isValid(convert(value.toFixed(decimals[unit]), unit));
        expect(accepts(min)).toBe(true);
        expect(accepts(max)).toBe(true);
        expect(accepts(min - step)).toBe(false);
        expect(accepts(max + step)).toBe(false);
      }
    }
  });
});

describe("weight display", () => {
  it.each([
    ["12.345", "kg", "12.345 kg (27.22 lb)"],
    ["26", "lb", "26.00 lb (11.79 kg)"],
    ["1.25", "lb", "1.25 lb (0.567 kg)"],
    ["1600", "lb", "1600.00 lb (725.75 kg)"],
    ["5.5", "oz", "5.5 oz (156 g)"],
    ["850", "g", "850 g (30.0 oz)"],
  ] as const)("shows %s %s first with its equivalent", (value, unit, expected) => {
    expect(formatWeight(vitalsKg(value, unit), unit)).toBe(expected);
  });

  it("rounds paired history from grams and keeps the exact kg preview", () => {
    expect(formatWeight(1.005, "lb")).toBe("2.22 lb (1.01 kg)");
    expect(formatWeight(11.795, "lb")).toBe("26.00 lb (11.80 kg)");
    expect(formatWeight(1.005, "lb", true)).toContain("(1.005 kg)");
    expect(formatWeight(11.795, "lb", true)).toContain("(11.795 kg)");
  });

  it("keeps sub-unit conversions within 0.05% for small patients", () => {
    for (const unit of ["lb", "oz"] as const) {
      const gramsPerUnit = unit === "lb" ? 453.59237 : 453.59237 / 16;
      for (let grams = 1; grams < gramsPerUnit; grams++) {
        const shown = Number(weightEntryText(grams / 1000, unit));
        const recovered = shown * gramsPerUnit;
        expect(Math.round(recovered)).toBe(grams);
        expect(Math.abs(recovered - grams) / grams).toBeLessThan(0.0005);
      }
    }
  });

  it("never shows a stored gram as zero", () => {
    expect(formatWeight("0.001", "kg")).toBe("0.001 kg (0.002205 lb)");
    expect(formatWeight("0.001", "lb")).toBe("0.002205 lb (0.001 kg)");
    expect(formatWeight("0.001", "oz")).toBe("0.03527 oz (1 g)");
    expect(formatWeight("0.001", "g")).toBe("1 g (0.03527 oz)");
  });

  it("names every stored weight exactly for correction", () => {
    const toKg = { kg: 1, lb: 0.45359237, oz: 0.45359237 / 16, g: 0.001 };
    for (const stored of [0.001, 0.023, 0.1, 10, 11.793, 11.795, 99999.999]) {
      for (const unit of WEIGHT_UNITS) {
        const text = weightEntryText(stored, unit);
        expect((Number(text) * toKg[unit]).toFixed(3)).toBe(stored.toFixed(3));
      }
    }
  });

  it("shows missing and unreadable values as a dash", () => {
    for (const value of [null, undefined, "", "heavy"]) {
      expect(formatWeight(value, "lb")).toBe("—");
      expect(formatTemperature(value, "F")).toBe("—");
    }
  });
});

describe("temperature", () => {
  it("stores C and shows the clinic unit", () => {
    expect(temperatureInputToCelsius("101.5", "F")).toBe("38.6");
    expect(temperatureInputToCelsius("38.6", "C")).toBe("38.6");
    expect(temperatureInputToCelsius("", "F")).toBe("");
    expect(formatTemperature("38.6", "F")).toBe("101.5 °F (38.6 °C)");
    expect(formatTemperature("38.6", "C")).toBe("38.6 °C (101.5 °F)");
  });

  it("matches the C policy at both ends", () => {
    expect(temperatureEntryBounds("C")).toEqual({ min: 20, max: 45, step: 0.1 });
    expect(temperatureEntryBounds("F")).toEqual({
      min: 68,
      max: 113,
      step: 0.1,
    });
    const accepts = (value: string) =>
      isVitalsOptionalTemperatureInputValid(
        temperatureInputToCelsius(value, "F"),
      );
    expect(accepts("68")).toBe(true);
    expect(accepts("113")).toBe(true);
    expect(accepts("67.9")).toBe(false);
    expect(accepts("113.1")).toBe(false);
    expect(accepts("101.55")).toBe(false);
  });
});

describe("weight entry guidance", () => {
  it("states the range and precision the unit accepts", () => {
    expect(
      weightEntryHint("oz", VITALS_WEIGHT_MIN_KG, VITALS_WEIGHT_MAX_KG),
    ).toBe("Enter 0.1 to 352739.6 oz, with at most 1 decimal place.");
    expect(
      weightEntryHint("lb", VITALS_WEIGHT_MIN_KG, VITALS_WEIGHT_MAX_KG),
    ).toBe("Enter 0.003 to 22046.226 lb, with at most 3 decimal places.");
    expect(
      weightEntryHint("g", VITALS_WEIGHT_MIN_KG, VITALS_WEIGHT_MAX_KG),
    ).toBe("Enter 1 to 10000000 g, in whole numbers.");
  });
});

describe("units changed in settings", () => {
  it("keeps only choices that differ from the saved units", () => {
    expect(changedClinicUnits(US, {})).toEqual({});
    expect(changedClinicUnits(US, { weightEntryUnit: "oz" })).toEqual({
      weightEntryUnit: "oz",
    });
    expect(
      changedClinicUnits(US, { weightEntryUnit: "lb", temperatureUnit: "C" }),
    ).toEqual({ temperatureUnit: "C" });
    expect(changedClinicUnits(US, US)).toEqual({});
  });
});

describe("units shown for an unsaved entry", () => {
  type Shown = EntryUnits<ClinicUnits | null>;
  const typedUnderUs: Shown = { units: US, drafted: true };

  it("keeps typed values in the units they were typed under", () => {
    expect(nextEntryUnits<ClinicUnits | null>({ units: US, drafted: false }, METRIC, true)).toEqual(
      typedUnderUs,
    );
    expect(nextEntryUnits(typedUnderUs, METRIC, true)).toEqual(typedUnderUs);
    expect(nextEntryUnits(typedUnderUs, null, true)).toEqual(typedUnderUs);
  });

  it("follows the setting once the entry is cleared", () => {
    const following: Shown = { units: METRIC, drafted: false };
    expect(nextEntryUnits(typedUnderUs, METRIC, false)).toEqual(following);
    // Cleared while the setting could not be read, then it recovers.
    const waiting = nextEntryUnits(typedUnderUs, null, false);
    expect(waiting).toEqual(typedUnderUs);
    expect(nextEntryUnits(waiting, METRIC, false)).toEqual(following);
  });

  it("shows no unit when the setting fails before anything is typed", () => {
    expect(
      nextEntryUnits<ClinicUnits | null>(
        { units: US, drafted: false },
        null,
        false,
      ),
    ).toEqual({ units: null, drafted: false });
  });
});

describe("measurement form wiring", () => {
  const squash = (source: string) => source.replace(/\s+/g, "");
  const chart = squash(
    readFileSync("app/(dashboard)/patients/[id]/page.tsx", "utf8"),
  );
  const card = squash(
    readFileSync("components/records/encounter-vitals-card.tsx", "utf8"),
  );
  const count = (source: string, call: string) =>
    source.split(squash(call)).length - 1;

  const vitalsHold = `= useEntryUnits(units, {
    temperatureC: form.temperatureC,
    weightKg: form.weightKg,
  });`;
  const vitalsTemperature = `temperatureInputToCelsius(
    form.temperatureC,
    temperatureChoice.source`;
  const vitalsWeight = `weightInputToKilograms(
    form.weightKg,
    weightChoice.source,
    VITALS_WEIGHT_MIN_KG,
    VITALS_WEIGHT_MAX_KG,
  )`;

  it("keeps the original units for conversions until the chart inputs are edited", () => {
    expect(
      count(chart, "weightChoice.edit(event.target.value); setWeightKg(event.target.value)"),
    ).toBe(1);
    expect(count(chart, 'if (k === "weightKg") weightChoice.edit(value);')).toBe(1);
    expect(
      count(chart, 'if (k === "temperatureC") temperatureChoice.edit(value);'),
    ).toBe(1);
    expect(count(chart, 'weightChoice.reset(); setWeightKg("");')).toBe(1);
    expect(
      count(
        chart,
        "temperatureChoice.reset(); weightChoice.reset(); setForm(initialVitalsForm());",
      ),
    ).toBe(1);
    expect(count(chart, "!!weightKg || malformedWeight.length > 0")).toBe(1);
    for (const source of [chart, card]) {
      expect(
        count(source, '!!form.weightKg || malformed.includes("weightKg")'),
      ).toBe(1);
      expect(
        count(
          source,
          '!!form.temperatureC || malformed.includes("temperatureC")',
        ),
      ).toBe(1);
    }
  });

  it("previews stored grams and lifts new-entry limits for converted chart weights", () => {
    for (const kg of ["canonicalPatientWeight", "canonicalWeight"]) {
      expect(count(chart, `formatWeight(${kg}, weightChoice.unit, true)`)).toBe(1);
      expect(chart).toContain(
        squash(`weightChoice.switched && ${kg} ? {step: "any"`),
      );
    }
  });

  it("shows the converted chart inputs at entry precision when switched", () => {
    expect(
      count(
        chart,
        "value={weightChoice.switched && canonicalPatientWeight ? weightEntryText(canonicalPatientWeight, weightChoice.unit) : weightKg}",
      ),
    ).toBe(1);
    expect(
      count(
        chart,
        "value={weightChoice.switched && canonicalWeight ? weightEntryText(canonicalWeight, weightChoice.unit) : form.weightKg}",
      ),
    ).toBe(1);
    expect(
      count(
        chart,
        "value={temperatureChoice.switched && canonicalTemperature ? String(temperatureInUnit(Number(canonicalTemperature), temperatureChoice.unit)) : form.temperatureC}",
      ),
    ).toBe(1);
  });

  it("converts chart weights with the unit they were typed in", () => {
    expect(
      count(
        chart,
        `const canonicalPatientWeight = weightEntryUnit
          ? weightInputToKilograms(
              weightKg,
              weightChoice.source,
              PATIENT_WEIGHT_MIN_KG,
              PATIENT_WEIGHT_MAX_KG,
            )
          : "";`,
      ),
    ).toBe(1);
    expect(
      count(
        chart,
        `useEntryUnits(verifiedRecordsSettings?.units.weightEntryUnit ?? null, {
          weightKg,
        });`,
      ),
    ).toBe(1);
    expect(count(chart, "{...weightFormProps} onSubmit={handleRecordWeight}")).toBe(1);
    expect(count(chart, "Weight ({weightChoice.unit})")).toBe(2);
    expect(count(chart, 'type="number" name="weightKg" {...(weightEntryUnit')).toBe(1);
    expect(
      count(
        chart,
        "canManagePatientDetail && isPatientWeightInputValid(canonicalPatientWeight) && malformedWeight.length === 0 &&",
      ),
    ).toBe(1);
  });

  it("converts patient vitals with the units they were typed in", () => {
    expect(count(chart, vitalsHold)).toBe(1);
    expect(count(chart, `const canonicalTemperature = ${vitalsTemperature},);`)).toBe(1);
    expect(count(chart, `const canonicalWeight = ${vitalsWeight};`)).toBe(1);
    expect(count(chart, "{...formProps} onSubmit={submit}")).toBe(1);
    expect(count(chart, 'type="number" name="temperatureC" {...temperatureEntryBounds(')).toBe(1);
    expect(count(chart, 'type="number" name="weightKg" {...weightEntryBounds(')).toBe(1);
    expect(count(chart, "hasVitalsFormContent && malformed.length === 0 &&")).toBe(1);
    // Every conversion on the page is one of the calls checked here.
    expect(count(chart, "weightInputToKilograms(")).toBe(2);
    expect(count(chart, "temperatureInputToCelsius(")).toBe(1);
  });

  it("converts visit vitals with the units they were typed in", () => {
    expect(count(card, vitalsHold)).toBe(1);
    expect(count(card, `const canonicalTemperature = entryUnits ? ${vitalsTemperature}) : "";`)).toBe(1);
    expect(count(card, `const canonicalWeight = entryUnits ? ${vitalsWeight} : "";`)).toBe(1);
    expect(count(card, "weightInputToKilograms(")).toBe(1);
    expect(count(card, "temperatureInputToCelsius(")).toBe(1);
  });
});
