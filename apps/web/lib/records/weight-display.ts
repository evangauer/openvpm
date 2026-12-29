import {
  weightEntryText,
  weightInputToKilograms,
  type WeightUnit,
} from "@/lib/clinic-units";
import {
  PATIENT_WEIGHT_MAX_KG,
  PATIENT_WEIGHT_MIN_KG,
} from "@/lib/records/patient-weight-policy";

export function weightDisplayInput(weightKg: string, unit: WeightUnit): string {
  return unit === "kg" ? weightKg : weightEntryText(weightKg, unit);
}

export function isUnchangedWeight(
  value: string,
  originalKg: string,
  unit: WeightUnit,
): boolean {
  return value.trim() === weightDisplayInput(originalKg, unit);
}

/** Avoid changing a stored measurement from rounding when only its date is corrected. */
export function correctedWeightKilograms(
  value: string,
  originalKg: string,
  unit: WeightUnit,
): string {
  if (isUnchangedWeight(value, originalKg, unit)) return originalKg;
  return weightInputToKilograms(
    value,
    unit,
    PATIENT_WEIGHT_MIN_KG,
    PATIENT_WEIGHT_MAX_KG,
  );
}
