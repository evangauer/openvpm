import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Drives the real components without a DOM. State lives in `cells` between
 * renders, and `elements` records what the component under test rendered, so a
 * test can call the same handlers a browser would.
 */
type Props = Record<string, unknown>;

const harness = vi.hoisted(() => ({
  cells: [] as unknown[],
  cursor: 0,
  elements: [] as {
    type: unknown;
    props: Record<string, unknown>;
    children: unknown[];
  }[],
  pending: false,
  mutate: vi.fn(),
  onSuccess: undefined as undefined | (() => unknown),
}));

vi.mock("react", async (importActual) => ({
  ...(await importActual<typeof import("react")>()),
  useState: (initial: unknown) => {
    const index = harness.cursor++;
    if (index >= harness.cells.length) {
      harness.cells.push(typeof initial === "function" ? initial() : initial);
    }
    return [
      harness.cells[index],
      (next: unknown) => {
        harness.cells[index] =
          typeof next === "function" ? next(harness.cells[index]) : next;
      },
    ];
  },
}));

vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

vi.mock("@/lib/trpc", () => {
  const main = {
    useMutation: (options: { onSuccess?: () => unknown }) => {
      harness.onSuccess = options.onSuccess;
      return { isPending: harness.pending, mutate: harness.mutate };
    },
  };
  const other = { useMutation: () => ({ isPending: false }) };
  const cache = { invalidate: async () => undefined };
  return {
    trpc: {
      useUtils: () => ({
        patients: { getById: cache },
        vitals: { listByAppointment: cache, listByPatient: cache },
        settings: { getPractice: cache },
        records: { settings: cache },
      }),
      vitals: {
        listByAppointment: {
          useQuery: () => ({ data: [], error: null, isLoading: false }),
        },
        record: main,
        markEnteredInError: other,
      },
      patients: { correctWeight: main },
      settings: { updateClinicUnits: main },
    },
  };
});

const { EncounterVitalsCard } =
  await import("@/components/records/encounter-vitals-card");
const { WeightCorrectionDialog } =
  await import("@/components/records/weight-correction-dialog");
const { ClinicUnitsSettingsCard } =
  await import("@/components/settings/clinic-units-settings");

const US = { weightEntryUnit: "lb", temperatureUnit: "F" } as const;
const METRIC = { weightEntryUnit: "kg", temperatureUnit: "C" } as const;

function draw<P extends object>(
  component: React.ComponentType<P>,
  props: P,
): string {
  harness.cursor = 0;
  harness.elements = [];
  return renderToStaticMarkup(
    React.createElement(component, props as P & React.Attributes),
  );
}

function propsOf(matches: (props: Props, type: unknown) => boolean): Props {
  const found = harness.elements.find(({ type, props }) =>
    matches(props, type),
  );
  if (!found) throw new Error("Element was not rendered");
  return found.props;
}

function call(props: Props, handler: string, event?: unknown): void {
  (props[handler] as (event: unknown) => void)(event);
}

beforeEach(() => {
  harness.cells = [];
  harness.pending = false;
  harness.mutate.mockReset();
  vi.stubGlobal("React", {
    ...React,
    createElement: (
      type: React.ElementType,
      props: Props | null,
      ...children: React.ReactNode[]
    ) => {
      harness.elements.push({ type, props: props ?? {}, children });
      return React.createElement(
        type,
        props as React.Attributes | null,
        ...children,
      );
    },
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

type CardProps = Parameters<typeof EncounterVitalsCard>[0];

function openVisitVitals(units: CardProps["units"], canRecord = true) {
  const text: Record<string, string> = {};
  let shownUnits = units;
  let markup = "";
  const redraw = () => {
    markup = draw(EncounterVitalsCard, {
      patientId: "patient",
      appointmentId: "appointment",
      canRecord,
      canCorrect: false,
      visitStateReady: true,
      visitOpen: true,
      units: shownUnits,
      unitsLoading: false,
      onRetryUnits: () => undefined,
    });
  };
  // What a browser number field reports for the text it displays.
  const reported = (shown = "") => (/^\d+(\.\d+)?$/.test(shown) ? shown : "");
  const form = () => propsOf((_props, type) => type === "form");
  redraw();
  return {
    markup: () => markup,
    choose: (label: string, value: string) => {
      const picker = propsOf((props) => props["aria-label"] === label);
      expect(picker.disabled).toBe(false);
      call(picker, "onChange", { target: { value } });
      redraw();
    },
    current: (name: string) =>
      propsOf((props) => props.name === name && props.type === "number").value,
    setUnits: (next: CardProps["units"]) => {
      shownUnits = next;
      redraw();
    },
    type: (name: string, shown: string) => {
      const before = reported(text[name]);
      text[name] = shown;
      const value = reported(shown);
      // React sends a change event only when the reported value changes.
      if (value !== before) {
        call(
          propsOf((props) => props.name === name && props.type === "number"),
          "onChange",
          { currentTarget: { name, value }, target: { name, value } },
        );
      }
      call(form(), "onInput", {
        currentTarget: {
          querySelectorAll: () =>
            Object.entries(text).map(([field, fieldText]) => ({
              name: field,
              validity: {
                badInput: fieldText !== "" && reported(fieldText) === "",
              },
            })),
        },
      });
      redraw();
    },
    submit: () => call(form(), "onSubmit", { preventDefault: () => undefined }),
    unmountForm: () => {
      (form().ref as (node: null) => void)(null);
      redraw();
    },
    saved: async () => {
      await harness.onSuccess?.();
      redraw();
    },
    saveDisabled: () => propsOf((props) => props.type === "submit").disabled,
  };
}

describe("visit vitals entry", () => {
  it.each([
    ["26", "lb", "101.5", "F", 11.793, 38.6],
    ["1", "oz", "38.6", "C", 0.028, 38.6],
    ["125", "g", "101.5", "F", 0.125, 38.6],
    ["11.793", "kg", "38.6", "C", 11.793, 38.6],
  ] as const)(
    "stores %s %s and %s %s",
    (weight, weightEntryUnit, temperature, temperatureUnit, kg, celsius) => {
      const card = openVisitVitals({ weightEntryUnit, temperatureUnit });
      card.type("weightKg", weight);
      card.type("temperatureC", temperature);
      card.submit();
      expect(harness.mutate).toHaveBeenCalledTimes(1);
      expect(harness.mutate.mock.calls[0]![0]).toMatchObject({
        weightKg: kg,
        temperatureC: celsius,
      });
    },
  );

  it("switches views without reinterpreting text or compounding rounding", async () => {
    const card = openVisitVitals(US);
    card.type("weightKg", "26");
    card.type("temperatureC", "101.4");
    card.choose("Weight unit", "kg");
    card.choose("Temperature unit", "C");
    expect(card.current("weightKg")).toBe("11.793");
    expect(card.current("temperatureC")).toBe("38.6");
    card.setUnits(METRIC);
    card.choose("Temperature unit", "F");
    expect(card.current("temperatureC")).toBe("101.4");
    card.choose("Weight unit", "oz");
    card.choose("Weight unit", "lb");
    expect(card.current("weightKg")).toBe("26");
    card.submit();
    expect(harness.mutate.mock.calls[0]![0]).toMatchObject({
      weightKg: 11.793,
      temperatureC: 38.6,
    });
    await card.saved();
    expect(card.markup()).toContain("Weight (kg)");
    expect(card.markup()).toContain("Temp (C)");
  });

  it("uses the selected unit for an edit before the next render", () => {
    const card = openVisitVitals(US);
    const picker = propsOf((p) => p["aria-label"] === "Weight unit");
    call(picker, "onChange", { target: { value: "g" } });
    card.type("weightKg", "5");
    expect(card.current("weightKg")).toBe("5");
    card.submit();
    expect(harness.mutate.mock.calls[0]![0]).toMatchObject({ weightKg: 0.005 });
  });

  it("previews the exact weight the visit will save", () => {
    const card = openVisitVitals(US);
    card.type("weightKg", "26.004");
    expect(card.markup()).toContain("11.795 kg");
    card.submit();
    expect(harness.mutate.mock.calls[0]![0]).toMatchObject({ weightKg: 11.795 });
  });

  it("saves edits in the chosen unit and preserves a gram through the ounce view", () => {
    const card = openVisitVitals(US);
    card.type("weightKg", "26");
    card.choose("Weight unit", "g");
    card.type("weightKg", "1");
    card.choose("Weight unit", "oz");
    expect(card.current("weightKg")).toBe("0.03527");
    const field = propsOf((p) => p.name === "weightKg" && p.type === "number");
    expect(field.step).toBe("any");
    expect(field.min).toBeUndefined();
    expect(field.max).toBeUndefined();
    card.choose("Temperature unit", "C");
    card.type("temperatureC", "37.2");
    card.choose("Temperature unit", "F");
    card.submit();
    expect(harness.mutate.mock.calls[0]![0]).toMatchObject({
      weightKg: 0.001,
      temperatureC: 37.2,
    });
  });

  it("locks both unit pickers while the visit is being saved", () => {
    harness.pending = true;
    openVisitVitals(US);
    for (const label of ["Weight unit", "Temperature unit"]) {
      expect(propsOf((p) => p["aria-label"] === label).disabled).toBe(true);
    }
  });

  it("blocks switching on invalid and incomplete entries until clear", () => {
    const card = openVisitVitals(US);
    card.choose("Weight unit", "g");
    for (const text of ["1.5", "1e"]) {
      card.type("weightKg", text);
      expect(propsOf((p) => p["aria-label"] === "Weight unit").disabled).toBe(
        true,
      );
      expect(card.saveDisabled()).toBe(true);
    }
    card.type("weightKg", "");
    expect(card.markup()).toContain("Weight (g)");
    card.choose("Weight unit", "oz");
  });

  it("keeps chosen units through a clear and retype until a successful save", async () => {
    const card = openVisitVitals(US);
    card.choose("Weight unit", "g");
    card.choose("Temperature unit", "C");
    card.type("weightKg", "1");
    card.type("temperatureC", "39");
    card.type("weightKg", "");
    card.type("temperatureC", "");
    expect(card.markup()).toContain("Weight (g)");
    expect(card.markup()).toContain("Temp (C)");
    card.type("weightKg", "5");
    card.type("temperatureC", "38.6");
    card.submit();
    expect(harness.mutate.mock.calls[0]![0]).toMatchObject({
      weightKg: 0.005,
      temperatureC: 38.6,
    });
    await card.saved();
    expect(card.markup()).toContain("Weight (lb)");
    expect(card.markup()).toContain("Temp (F)");
  });

  it("stores typed values in the units they were typed under", async () => {
    const card = openVisitVitals(US);
    card.type("weightKg", "26");
    card.type("temperatureC", "101.5");
    card.setUnits(METRIC);
    expect(card.markup()).toContain("Weight (lb)");
    expect(card.markup()).toContain("Temp (F)");
    card.submit();
    expect(harness.mutate.mock.calls[0]![0]).toMatchObject({
      weightKg: 11.793,
      temperatureC: 38.6,
    });
    await card.saved();
    expect(card.markup()).toContain("Weight (kg)");
    expect(card.markup()).toContain("Temp (C)");
  });

  it("keeps the unit and refuses to save while a number is malformed", () => {
    const card = openVisitVitals(US);
    card.type("weightKg", "26");
    card.setUnits(METRIC);
    card.type("weightKg", "26e");
    expect(card.markup()).toContain("Weight (lb)");
    expect(card.markup()).toContain("incomplete or not a number");

    // Editing the other field neither releases the unit nor allows a save.
    card.type("temperatureC", "101.5");
    expect(card.markup()).toContain("Weight (lb)");
    expect(card.markup()).toContain("Temp (F)");
    expect(card.saveDisabled()).toBe(true);
    card.submit();
    expect(harness.mutate).not.toHaveBeenCalled();

    card.type("weightKg", "26");
    expect(card.saveDisabled()).toBe(false);
    card.submit();
    expect(harness.mutate.mock.calls[0]![0]).toMatchObject({
      weightKg: 11.793,
      temperatureC: 38.6,
    });
  });

  it("notices malformed text and its clearing when the value never changes", () => {
    const card = openVisitVitals(US);
    card.type("weightKg", "e");
    card.setUnits(METRIC);
    expect(card.markup()).toContain("Weight (lb)");
    card.type("weightKg", "");
    expect(card.markup()).toContain("Weight (kg)");
    expect(card.markup()).not.toContain("incomplete or not a number");
  });

  it("does not drop another malformed vital from a save", () => {
    const card = openVisitVitals(US);
    card.type("weightKg", "26");
    card.type("heartRateBpm", "12e");
    card.submit();
    expect(harness.mutate).not.toHaveBeenCalled();
    card.type("heartRateBpm", "");
    card.submit();
    expect(harness.mutate).toHaveBeenCalledTimes(1);
  });

  it("follows recovered units after a clear during a failed read", () => {
    const card = openVisitVitals(US);
    card.type("weightKg", "26");
    card.setUnits(null);
    expect(card.markup()).toContain("Weight (lb)");
    card.type("weightKg", "");
    expect(card.markup()).toContain("Weight (lb)");
    card.setUnits(METRIC);
    expect(card.markup()).toContain("Weight (kg)");
  });

  it("forgets malformed text once its form leaves the page", () => {
    const card = openVisitVitals(US);
    card.type("weightKg", "26e");
    card.setUnits(METRIC);
    card.unmountForm();
    expect(card.markup()).toContain("Weight (kg)");
    expect(card.markup()).not.toContain("incomplete or not a number");
  });

  it("gives entry advice after a failed read only to people who can record", () => {
    expect(openVisitVitals(null).markup()).toContain(
      "Load the units to enter a temperature or weight.",
    );
    harness.cells = [];
    const readOnly = openVisitVitals(null, false).markup();
    expect(readOnly).toContain("Clinic units could not be loaded.");
    expect(readOnly).not.toContain("Load the units to enter");
  });
});

describe("weight correction", () => {
  type DialogProps = Parameters<typeof WeightCorrectionDialog>[0];

  function openCorrection(weightUnit: DialogProps["weightUnit"]) {
    const redraw = (unit: DialogProps["weightUnit"]) => {
      draw(WeightCorrectionDialog, {
        patientId: "patient",
        weight: {
          id: "weight",
          weightKg: "0.156",
          recordedAt: "2024-06-01T12:00:00Z",
        },
        timeZone: "UTC",
        weightUnit: unit,
        onSaved: () => undefined,
      });
    };
    redraw(weightUnit);
    call(
      propsOf((props) => props.variant === "ghost"),
      "onClick",
    );
    redraw(weightUnit);
    call(
      propsOf((_props, type) => type === "textarea"),
      "onChange",
      { target: { value: "Entered for the wrong visit" } },
    );
    redraw(weightUnit);
    return {
      redraw,
      choose: (value: DialogProps["weightUnit"]) => {
        const picker = propsOf((props) => props.label === "Weight unit");
        call(picker, "select", value);
        redraw(weightUnit);
      },
      type: (value: string, unit: DialogProps["weightUnit"]) => {
        call(
          propsOf((props) => props.type === "number"),
          "onChange",
          { target: { value } },
        );
        redraw(unit);
      },
      submit: () =>
        call(
          propsOf((_props, type) => type === "form"),
          "onSubmit",
          { preventDefault: () => undefined },
        ),
      guidance: () =>
        harness.elements
          .filter(({ props }) => props.role === "alert")
          .flatMap(({ children }) => children)
          .join(""),
    };
  }

  it("previews the stored grams before submitting a correction in pounds", () => {
    const dialog = openCorrection("lb");
    dialog.type("26.004", "lb");
    const picker = propsOf((props) => props.label === "Weight unit");
    expect(picker.preview).toContain("11.795 kg");
    dialog.submit();
    expect(harness.mutate.mock.calls[0]![0]).toMatchObject({
      weightKg: "11.795",
    });
  });

  it("does not rewrite the saved weight when changing units before a date correction", () => {
    const dialog = openCorrection("oz");
    dialog.choose("lb");
    dialog.choose("g");
    expect(propsOf((props) => props.type === "number").value).toBe("156");
    call(
      propsOf((props) => props.type === "datetime-local"),
      "onChange",
      { target: { value: "2024-05-30T12:00" } },
    );
    dialog.redraw("oz");
    dialog.submit();
    expect(harness.mutate.mock.calls[0]![0]).toMatchObject({
      weightKg: "0.156",
      recordedAt: new Date("2024-05-30T12:00:00Z"),
    });
  });

  it("keeps the correction unit on clear but resets it when reopened", () => {
    const dialog = openCorrection("lb");
    dialog.choose("g");
    dialog.type("", "lb");
    const picker = () => propsOf((props) => props.label === "Weight unit");
    expect(picker().disabled).toBe(false);
    expect(picker().unit).toBe("g");
    dialog.type("5", "lb");
    dialog.submit();
    expect(harness.mutate.mock.calls[0]![0]).toMatchObject({
      weightKg: "0.005",
    });
    harness.onSuccess?.();
    dialog.redraw("lb");
    call(
      propsOf((props) => props.variant === "ghost"),
      "onClick",
    );
    dialog.redraw("lb");
    expect(picker().unit).toBe("lb");
  });

  it("uses the selected correction unit after editing", () => {
    const dialog = openCorrection("oz");
    dialog.choose("g");
    dialog.type("100", "lb");
    dialog.submit();
    expect(harness.mutate.mock.calls[0]![0]).toMatchObject({ weightKg: "0.1" });
  });

  it("converts with the unit the dialog opened under", () => {
    const dialog = openCorrection("oz");
    dialog.type("6.5", "g");
    dialog.submit();
    expect(harness.mutate.mock.calls[0]![0]).toMatchObject({
      weightKg: "0.184",
    });
  });

  it("leaves the stored weight alone when only the date is corrected", () => {
    const dialog = openCorrection("oz");
    dialog.redraw("kg");
    expect(dialog.guidance()).toBe("");
    dialog.submit();
    expect(harness.mutate.mock.calls[0]![0]).toMatchObject({
      weightKg: "0.156",
    });
  });

  it("says which ounce entries are accepted and refuses the rest", () => {
    const dialog = openCorrection("oz");
    // An empty value is also what a malformed number reports.
    for (const value of ["6.55", ""]) {
      dialog.type(value, "oz");
      expect(dialog.guidance()).toContain("with at most 1 decimal place.");
      dialog.submit();
    }
    expect(harness.mutate).not.toHaveBeenCalled();
    dialog.type("6.5", "oz");
    expect(dialog.guidance()).toBe("");
  });
});

describe("saving clinic units", () => {
  function openSettings() {
    let settings: unknown = { units: US };
    const redraw = () => draw(ClinicUnitsSettingsCard, { settings });
    const selects = () =>
      harness.elements.filter(({ type }) => type === "select");
    const save = () => propsOf((props) => props.type === "button");
    redraw();
    return {
      choose: (index: 0 | 1, value: string) => {
        call(selects()[index]!.props, "onChange", { target: { value } });
        redraw();
      },
      savedElsewhere: (units: unknown) => {
        settings = { units };
        redraw();
      },
      shown: () => selects().map(({ props }) => props.value),
      disabled: () => save().disabled,
      save: () => call(save(), "onClick"),
    };
  }

  it("sends only the changed unit, keeping one saved elsewhere", () => {
    const card = openSettings();
    card.choose(1, "C");
    card.savedElsewhere({ weightEntryUnit: "g", temperatureUnit: "F" });
    expect(card.shown()).toEqual(["g", "C"]);
    card.save();
    expect(harness.mutate).toHaveBeenCalledWith({ temperatureUnit: "C" });
  });

  it("drops a reverted choice and has nothing to save without one", () => {
    const card = openSettings();
    expect(card.disabled()).toBe(true);
    card.choose(0, "oz");
    expect(card.disabled()).toBe(false);
    card.choose(0, "lb");
    expect(card.disabled()).toBe(true);
    // The reverted choice does not come back when the saved unit changes.
    card.savedElsewhere({ weightEntryUnit: "g", temperatureUnit: "F" });
    expect(card.shown()).toEqual(["g", "F"]);
    expect(card.disabled()).toBe(true);
  });

  it("forgets a choice for good once it is saved elsewhere", () => {
    const card = openSettings();
    card.choose(0, "oz");
    card.savedElsewhere({ weightEntryUnit: "oz", temperatureUnit: "F" });
    expect(card.disabled()).toBe(true);
    card.savedElsewhere({ weightEntryUnit: "g", temperatureUnit: "F" });
    expect(card.shown()).toEqual(["g", "F"]);
    expect(card.disabled()).toBe(true);
    card.choose(1, "C");
    card.save();
    expect(harness.mutate).toHaveBeenCalledTimes(1);
    expect(harness.mutate).toHaveBeenCalledWith({ temperatureUnit: "C" });
  });

  it("keeps the other pending choice when one is saved elsewhere", () => {
    const card = openSettings();
    card.choose(0, "oz");
    card.choose(1, "C");
    card.savedElsewhere({ weightEntryUnit: "lb", temperatureUnit: "C" });
    expect(card.shown()).toEqual(["oz", "C"]);
    card.savedElsewhere({ weightEntryUnit: "lb", temperatureUnit: "F" });
    expect(card.shown()).toEqual(["oz", "F"]);
    card.save();
    expect(harness.mutate).toHaveBeenCalledTimes(1);
    expect(harness.mutate).toHaveBeenCalledWith({ weightEntryUnit: "oz" });
  });
});
