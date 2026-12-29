import {
  ambulatoryWorkspaceSettings,
  celsiusToFahrenheit,
  fahrenheitToCelsius,
  roundClinicalMeasurement,
} from "@/lib/ambulatory-workspace";
import {
  VITALS_TEMPERATURE_MAX_C,
  VITALS_TEMPERATURE_MIN_C,
  VITALS_TEMPERATURE_SCALE,
  VITALS_TEMPERATURE_STEP,
} from "@/lib/records/vitals-policy";

export const WEIGHT_UNITS = ["kg", "lb", "oz", "g"] as const;
export type WeightUnit = (typeof WEIGHT_UNITS)[number];

export const TEMPERATURE_UNITS = ["C", "F"] as const;
export type TemperatureUnit = (typeof TEMPERATURE_UNITS)[number];

export interface ClinicUnits {
  weightEntryUnit: WeightUnit;
  temperatureUnit: TemperatureUnit;
}

/** Weights and temperatures are always stored in these units. */
export const STORED_UNITS: ClinicUnits = {
  weightEntryUnit: "kg",
  temperatureUnit: "C",
};

const KILOGRAMS_PER_POUND = 0.45359237;
const STORED_WEIGHT_SCALE = 3;
/** Absorbs floating point error at a limit; far below the stored gram. */
const CONVERSION_TOLERANCE = 1e-6;

/**
 * entryDecimals limits new entries. displayDecimals is the finest precision
 * that always reads back as typed. storedDecimals is fine enough to name every
 * stored gram, so a saved weight can be shown for correction without loss.
 */
const WEIGHT_UNIT_SPECS: Record<
  WeightUnit,
  {
    kilograms: number;
    entryDecimals: number;
    displayDecimals: number;
    storedDecimals: number;
  }
> = {
  kg: {
    kilograms: 1,
    entryDecimals: 3,
    displayDecimals: 3,
    storedDecimals: 3,
  },
  lb: {
    kilograms: KILOGRAMS_PER_POUND,
    entryDecimals: 3,
    displayDecimals: 2,
    storedDecimals: 3,
  },
  oz: {
    kilograms: KILOGRAMS_PER_POUND / 16,
    entryDecimals: 1,
    displayDecimals: 1,
    storedDecimals: 2,
  },
  g: {
    kilograms: 0.001,
    entryDecimals: 0,
    displayDecimals: 0,
    storedDecimals: 0,
  },
};

/** Never a valid measurement, so an unusable entry cannot pass as kg or C. */
const INVALID_ENTRY = "NaN";

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/**
 * Clinic-wide units from the schemaless practice settings. A missing or
 * malformed choice falls back to the older ambulatory measurement preference,
 * whether or not that workspace is enabled, and then to kg and C.
 */
export function clinicUnits(practiceSettings: unknown): ClinicUnits {
  const saved =
    isRecord(practiceSettings) && isRecord(practiceSettings.units)
      ? practiceSettings.units
      : {};
  const usCustomary =
    ambulatoryWorkspaceSettings(practiceSettings).measurementSystem ===
    "us_customary";
  return {
    weightEntryUnit:
      WEIGHT_UNITS.find((unit) => unit === saved.weightEntryUnit) ??
      (usCustomary ? "lb" : "kg"),
    temperatureUnit:
      TEMPERATURE_UNITS.find((unit) => unit === saved.temperatureUnit) ??
      (usCustomary ? "F" : "C"),
  };
}

function isDecimalEntry(value: string, maxDecimals: number): boolean {
  const match = /^(?:\d+(?:\.(\d*))?|\.(\d+))$/.exec(value);
  return match !== null && (match[1] ?? match[2] ?? "").length <= maxDecimals;
}

function toStoredKilograms(value: number, unit: WeightUnit): number {
  return roundClinicalMeasurement(
    value * WEIGHT_UNIT_SPECS[unit].kilograms,
    STORED_WEIGHT_SCALE,
  );
}

/**
 * Typed weight to the kg string that the weight policies validate. The limits
 * apply before rounding to the stored scale, so rounding cannot move an
 * out-of-range entry back into range.
 */
export function weightInputToKilograms(
  value: string,
  unit: WeightUnit,
  minKg: number,
  maxKg: number,
): string {
  const trimmed = value.trim();
  if (!trimmed || unit === "kg") return trimmed;
  const { kilograms, entryDecimals } = WEIGHT_UNIT_SPECS[unit];
  if (!isDecimalEntry(trimmed, entryDecimals)) return INVALID_ENTRY;
  const exactKg = Number(trimmed) * kilograms;
  return exactKg >= minKg - CONVERSION_TOLERANCE &&
    exactKg <= maxKg + CONVERSION_TOLERANCE
    ? String(toStoredKilograms(Number(trimmed), unit))
    : INVALID_ENTRY;
}

/** Typed temperature to the C string that the vitals policy validates. */
export function temperatureInputToCelsius(
  value: string,
  unit: TemperatureUnit,
): string {
  const trimmed = value.trim();
  if (!trimmed || unit === "C") return trimmed;
  return isDecimalEntry(trimmed, VITALS_TEMPERATURE_SCALE)
    ? String(
        roundClinicalMeasurement(
          fahrenheitToCelsius(Number(trimmed)),
          VITALS_TEMPERATURE_SCALE,
        ),
      )
    : INVALID_ENTRY;
}

/** Compact text that converts back to the stored gram. */
export function weightEntryText(
  weightKg: number | string,
  unit: WeightUnit,
): string {
  const { kilograms, storedDecimals } = WEIGHT_UNIT_SPECS[unit];
  const stored = roundClinicalMeasurement(
    Number(weightKg),
    STORED_WEIGHT_SCALE,
  );
  // A gram rounds back from 0.04 oz, but that overstates it by 13%.
  // Below one imperial unit, keep four significant digits for display.
  if ((unit === "lb" || unit === "oz") && stored > 0 && stored < kilograms) {
    return String(Number((stored / kilograms).toPrecision(4)));
  }
  for (let decimals = 0; decimals < storedDecimals; decimals += 1) {
    const candidate = roundClinicalMeasurement(stored / kilograms, decimals);
    if (toStoredKilograms(candidate, unit) === stored) return String(candidate);
  }
  return String(roundClinicalMeasurement(stored / kilograms, storedDecimals));
}

/** Stored kg rounded for reading. Charts use weightEntryText instead. */
function weightInUnit(weightKg: number, unit: WeightUnit): number {
  const { kilograms, displayDecimals } = WEIGHT_UNIT_SPECS[unit];
  const value = weightKg / kilograms;
  // Small patients keep stored precision so a few grams never read as zero.
  return value < 1
    ? Number(weightEntryText(weightKg, unit))
    : roundClinicalMeasurement(value, displayDecimals);
}

export function temperatureInUnit(
  temperatureC: number,
  unit: TemperatureUnit,
): number {
  return roundClinicalMeasurement(
    unit === "F" ? celsiusToFahrenheit(temperatureC) : temperatureC,
  );
}

function formatStored(
  value: number | string | null | undefined,
  format: (value: number) => string,
): string {
  if (value === null || value === undefined || value === "") return "—";
  const parsed = Number(value);
  return Number.isFinite(parsed) ? format(parsed) : "—";
}

export function pairedWeightUnit(unit: WeightUnit): WeightUnit {
  return ({ kg: "lb", lb: "kg", oz: "g", g: "oz" } as const)[unit];
}

function weightLabel(
  kg: number,
  unit: WeightUnit,
  precise: boolean,
  primary = false,
) {
  const value = weightInUnit(kg, unit);
  // Round the secondary kg label from whole grams. Formatting 1.005
  // directly with toFixed(2) would display 1.00 instead of 1.01.
  if (unit === "kg" && !primary && !precise && value >= 1) {
    const hundredths = Math.round(Math.round(value * 1000) / 10);
    return (hundredths / 100).toFixed(2) + " kg";
  }
  const text =
    precise ||
    value < 1 ||
    (primary && unit === "kg" && kg !== roundClinicalMeasurement(kg, 2))
      ? weightEntryText(kg, unit)
      : value.toFixed(unit === "g" ? 0 : unit === "oz" ? 1 : 2);
  return `${text} ${unit}`;
}

export function formatWeight(
  weightKg: number | string | null | undefined,
  unit: WeightUnit,
  precise = false,
): string {
  return formatStored(weightKg, (kg) => {
    const other = pairedWeightUnit(unit);
    return `${weightLabel(kg, unit, precise, true)} (${weightLabel(kg, other, precise)})`;
  });
}

export function formatTemperature(
  temperatureC: number | string | null | undefined,
  unit: TemperatureUnit,
): string {
  return formatStored(temperatureC, (value) => {
    const other = unit === "F" ? "C" : "F";
    const label = (u: TemperatureUnit) =>
      `${temperatureInUnit(value, u).toFixed(1)} °${u}`;
    return `${label(unit)} (${label(other)})`;
  });
}

/**
 * Input limits for a new entry in the unit. Both ends are inside the policy
 * before rounding, and min is a whole number of steps because browsers count
 * steps from min.
 */
export function weightEntryBounds(
  unit: WeightUnit,
  minKg: number,
  maxKg: number,
): { min: number; max: number; step: number } {
  const { kilograms, entryDecimals } = WEIGHT_UNIT_SPECS[unit];
  const stepsPerUnit = 10 ** entryDecimals;
  return {
    min:
      Math.ceil((minKg / kilograms) * stepsPerUnit - CONVERSION_TOLERANCE) /
      stepsPerUnit,
    max:
      Math.floor((maxKg / kilograms) * stepsPerUnit + CONVERSION_TOLERANCE) /
      stepsPerUnit,
    step: 1 / stepsPerUnit,
  };
}

export function temperatureEntryBounds(unit: TemperatureUnit): {
  min: number;
  max: number;
  step: number;
} {
  return {
    min: temperatureInUnit(VITALS_TEMPERATURE_MIN_C, unit),
    max: temperatureInUnit(VITALS_TEMPERATURE_MAX_C, unit),
    step: VITALS_TEMPERATURE_STEP,
  };
}

/** Says which new entries the unit accepts, for an entry that was refused. */
export function weightEntryHint(
  unit: WeightUnit,
  minKg: number,
  maxKg: number,
): string {
  const { min, max } = weightEntryBounds(unit, minKg, maxKg);
  const { entryDecimals } = WEIGHT_UNIT_SPECS[unit];
  const precision =
    entryDecimals === 0
      ? "in whole numbers"
      : `with at most ${entryDecimals} decimal place${entryDecimals === 1 ? "" : "s"}`;
  return `Enter ${min} to ${max} ${unit}, ${precision}.`;
}

/** Only the choices that differ from what the clinic already uses. */
export function changedClinicUnits(
  saved: ClinicUnits,
  draft: Partial<ClinicUnits>,
): Partial<ClinicUnits> {
  const { weightEntryUnit, temperatureUnit } = draft;
  return {
    ...(weightEntryUnit && weightEntryUnit !== saved.weightEntryUnit
      ? { weightEntryUnit }
      : {}),
    ...(temperatureUnit && temperatureUnit !== saved.temperatureUnit
      ? { temperatureUnit }
      : {}),
  };
}

export interface EntryUnits<T> {
  units: T;
  /** True from the first typed text until an empty form follows the setting. */
  drafted: boolean;
}

/**
 * Units a measurement form shows next. Typed text keeps the units it was typed
 * under when the clinic setting changes or stops loading. An empty form follows
 * the setting, waiting for one if the last read failed while it held text.
 */
export function nextEntryUnits<T>(
  shown: EntryUnits<T>,
  current: T,
  hasEntry: boolean,
): EntryUnits<T> {
  if (hasEntry) return { units: shown.units ?? current, drafted: true };
  if (current === null && shown.drafted) return shown;
  return { units: current, drafted: false };
}
