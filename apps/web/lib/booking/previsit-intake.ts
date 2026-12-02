import { z } from "zod";

export const PREVISIT_INTAKE_FIELD_MAX_LENGTH = 500;

/**
 * Stable display catalog shared by booking-page settings and the public form.
 * Service address intentionally comes first so a field veterinarian can find
 * the visit even when lower-priority history fills the appointment note.
 */
export const PREVISIT_INTAKE_FIELD_DEFINITIONS = [
  {
    key: "serviceAddress",
    label: "Service or farm address",
    placeholder: "Street address, farm name, gate, unit, or arrival directions",
  },
  {
    key: "symptoms",
    label: "Current signs or symptoms",
    placeholder: "What are you seeing right now?",
  },
  {
    key: "concernOnset",
    label: "When it started or changed",
    placeholder: "Include timing and whether it is improving or getting worse",
  },
  {
    key: "currentMedications",
    label: "Current medications or supplements",
    placeholder: "Names, doses, and timing if known",
  },
  {
    key: "allergies",
    label: "Known allergies or past reactions",
    placeholder: "Include medications, vaccines, foods, or other reactions",
  },
  {
    key: "medicalHistory",
    label: "Relevant medical history",
    placeholder: "Previous diagnoses, procedures, or similar episodes",
  },
  {
    key: "diet",
    label: "Diet",
    placeholder: "Food, grazing, recent changes, or possible exposures",
  },
  {
    key: "handlingNotes",
    label: "Handling or access notes",
    placeholder:
      "Temperament, restraint needs, gate directions, or arrival notes",
  },
] as const;

export type PrevisitIntakeFieldKey =
  (typeof PREVISIT_INTAKE_FIELD_DEFINITIONS)[number]["key"];

const PREVISIT_INTAKE_FIELD_KEYS = PREVISIT_INTAKE_FIELD_DEFINITIONS.map(
  ({ key }) => key,
) as [PrevisitIntakeFieldKey, ...PrevisitIntakeFieldKey[]];

/** Strict validation for a single configurable intake field key. */
export const previsitIntakeFieldKeyInput = z.enum(PREVISIT_INTAKE_FIELD_KEYS);

const optionalIntakeText = z
  .string()
  .trim()
  .max(PREVISIT_INTAKE_FIELD_MAX_LENGTH)
  .optional()
  .transform((value) => value || undefined)
  .optional();

/**
 * Owner-reported context collected before a public booking request.
 *
 * These answers are intentionally kept separate from permanent client
 * demographics and verified clinical records. Staff reconcile them before
 * promoting anything into the authoritative chart or client profile.
 */
export const previsitIntakeInput = z
  .object({
    serviceAddress: optionalIntakeText,
    symptoms: optionalIntakeText,
    concernOnset: optionalIntakeText,
    currentMedications: optionalIntakeText,
    allergies: optionalIntakeText,
    medicalHistory: optionalIntakeText,
    diet: optionalIntakeText,
    handlingNotes: optionalIntakeText,
  })
  .strict();

export type PrevisitIntake = z.infer<typeof previsitIntakeInput>;
