"use client";

import { useCallback, useState } from "react";
import { nextEntryUnits, type EntryUnits } from "@/lib/clinic-units";

export const MALFORMED_ENTRY_MESSAGE =
  "One of the numbers is incomplete or not a number. Fix or clear it before saving.";

/**
 * Units for a measurement form. They follow the clinic setting while its
 * measurement fields are empty and stay fixed while any of them holds text, so
 * a settings refresh can never relabel what someone typed.
 *
 * A number field holding text such as "26e" reports an empty value, and React
 * sends no change event when that text is then cleared. The form therefore
 * listens to every input event and reads what each number field really holds.
 *
 * @param measurements current values, keyed by the name of each unit field
 */
export function useEntryUnits<T>(
  current: T,
  measurements: Record<string, string>,
) {
  const [malformed, setMalformed] = useState<string[]>([]);
  const [shown, setShown] = useState<EntryUnits<T>>({
    units: current,
    drafted: false,
  });
  const hasEntry = Object.entries(measurements).some(
    ([name, value]) => value.trim().length > 0 || malformed.includes(name),
  );
  const next = nextEntryUnits(shown, current, hasEntry);
  if (next.units !== shown.units || next.drafted !== shown.drafted) {
    setShown(next);
  }

  // Text the form state never saw is gone once the form leaves the page.
  const ref = useCallback((form: HTMLFormElement | null) => {
    if (!form) setMalformed([]);
  }, []);

  return {
    entryUnits: next.units,
    /** Names of number fields whose text the browser cannot read. */
    malformed,
    /** Spread onto the form element that holds the fields. */
    formProps: {
      ref,
      onInput: (event: { currentTarget: HTMLFormElement }) => {
        const fields = event.currentTarget.querySelectorAll<HTMLInputElement>(
          'input[type="number"]',
        );
        setMalformed(
          Array.from(fields)
            .filter((field) => field.validity.badInput)
            .map((field) => field.name),
        );
      },
    },
  };
}

/**
 * Switching changes only the view. Keep the original text and its unit until
 * the next edit so repeated switches never compound rounding errors.
 */
export function useUnitChoice<T extends string>(initial: T, hasText: boolean) {
  const [{ selected, typed }, setChoice] = useState<{
    selected: T | null;
    typed: T | null;
  }>({ selected: null, typed: null });
  const source = hasText ? (typed ?? initial) : initial;
  const unit = selected ?? source;
  return {
    source,
    unit,
    switched: hasText && source !== unit,
    select: (next: T) =>
      setChoice((previous) => ({ ...previous, selected: next })),
    reset: () => setChoice({ selected: null, typed: null }),
    // Read any selection queued in this batch. Clearing the text releases
    // its source unit but keeps the user's explicit choice for the next edit.
    edit: (value: string) =>
      setChoice((previous) => ({
        ...previous,
        typed: value ? (previous.selected ?? initial) : null,
      })),
  };
}
