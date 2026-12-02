"use client";

import Link from "next/link";
import {
  PREVISIT_INTAKE_FIELD_DEFINITIONS,
  type PrevisitIntakeFieldKey,
} from "@/lib/booking/previsit-intake";

export type BookingIntakeSettingsProps = {
  selectedFieldKeys: readonly PrevisitIntakeFieldKey[];
  onChange: (selectedFieldKeys: PrevisitIntakeFieldKey[]) => void;
  /** A published booking form asked instead of the standard fields. */
  intakeFormId?: string | null;
  bookingForms?: readonly { id: string; name: string }[];
  onFormChange?: (intakeFormId: string | null) => void;
  disabled?: boolean;
};

/** Controlled field picker for the clinic's public appointment request. */
export function BookingIntakeSettings({
  selectedFieldKeys,
  onChange,
  intakeFormId = null,
  bookingForms = [],
  onFormChange,
  disabled = false,
}: BookingIntakeSettingsProps) {
  const usingForm = Boolean(intakeFormId);
  const selectedFieldKeySet = new Set(selectedFieldKeys);

  function updateField(fieldKey: PrevisitIntakeFieldKey, checked: boolean) {
    if (selectedFieldKeySet.has(fieldKey) === checked) return;

    const nextFieldKeys = PREVISIT_INTAKE_FIELD_DEFINITIONS.flatMap(
      ({ key }) =>
        (key === fieldKey ? checked : selectedFieldKeySet.has(key))
          ? [key]
          : [],
    );
    onChange(nextFieldKeys);
  }

  return (
    <section
      className="space-y-4 rounded-xl border border-gray-200 p-4"
      aria-labelledby="booking-intake-settings-heading"
    >
      <div>
        <h3
          id="booking-intake-settings-heading"
          className="text-sm font-semibold text-gray-900"
        >
          Pre-visit intake
        </h3>
        <p className="mt-1 text-sm text-gray-500">
          These questions appear on the public appointment request. Answers
          remain owner-reported and are saved with the request. They
          do not overwrite saved client or patient information.
        </p>
      </div>

      <fieldset className="space-y-2" disabled={disabled}>
        <legend className="sr-only">Intake questions</legend>
        <label className="flex items-center gap-2 text-sm text-gray-800">
          <input
            type="radio"
            name="booking-intake-source"
            checked={!usingForm}
            onChange={() => onFormChange?.(null)}
            className="h-4 w-4 accent-teal-600"
          />
          Standard questions
        </label>
        <label className="flex items-center gap-2 text-sm text-gray-800">
          <input
            type="radio"
            name="booking-intake-source"
            checked={usingForm}
            disabled={!bookingForms.length}
            onChange={() => onFormChange?.(bookingForms[0]?.id ?? null)}
            className="h-4 w-4 accent-teal-600"
          />
          A booking form from Forms
        </label>
        {!bookingForms.length ? (
          <p className="pl-6 text-sm text-gray-500">
            Build and publish a booking form in{" "}
            <Link href="/forms" className="font-medium text-teal-700 hover:underline">
              Forms
            </Link>{" "}
            to ask your own questions, such as fasting or medications before
            surgery.
          </p>
        ) : null}
      </fieldset>

      {usingForm ? (
        <div className="space-y-1.5">
          <label
            htmlFor="booking-intake-form"
            className="block text-sm font-medium text-gray-800"
          >
            Booking form
          </label>
          <select
            id="booking-intake-form"
            value={intakeFormId ?? ""}
            disabled={disabled}
            onChange={(event) => onFormChange?.(event.target.value || null)}
            className="w-full rounded-lg border border-gray-300 px-3 py-2 text-sm focus:border-teal-500 focus:outline-none focus:ring-1 focus:ring-teal-500"
          >
            {bookingForms.map((form) => (
              <option key={form.id} value={form.id}>
                {form.name}
              </option>
            ))}
          </select>
        </div>
      ) : null}

      <fieldset className="space-y-3" disabled={disabled} hidden={usingForm}>
        <legend className="sr-only">Public appointment request fields</legend>
        {PREVISIT_INTAKE_FIELD_DEFINITIONS.map((field) => {
          const inputId = `booking-intake-${field.key}`;

          return (
            <div key={field.key} className="flex items-start gap-3">
              <input
                id={inputId}
                type="checkbox"
                checked={selectedFieldKeySet.has(field.key)}
                disabled={disabled}
                onChange={(event) =>
                  updateField(field.key, event.currentTarget.checked)
                }
                className="mt-1 h-4 w-4 rounded border-gray-300 accent-teal-600"
              />
              <label htmlFor={inputId} className="min-w-0 text-sm">
                <span className="block font-medium text-gray-800">
                  {field.label}
                </span>
                <span className="block text-gray-500">{field.placeholder}</span>
              </label>
            </div>
          );
        })}
      </fieldset>

      <p className="text-sm text-gray-500" hidden={usingForm}>
        All fields are optional. Leave every field unchecked to hide this
        section from the public request form.
      </p>
    </section>
  );
}
