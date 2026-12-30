import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  correctedWeightKilograms,
  isUnchangedWeight,
  weightDisplayInput,
} from "../weight-display";
import { WEIGHT_UNITS } from "../../clinic-units";
import { isPatientWeightInputValid } from "../patient-weight-policy";

const dialogSource = readFileSync(
  "components/records/weight-correction-dialog.tsx",
  "utf8",
);

describe("weight correction display units", () => {
  it("shows stored kilograms in the clinic unit and converts the edit back", () => {
    expect(weightDisplayInput("10", "lb")).toBe("22.046");
    expect(weightDisplayInput("11.793", "lb")).toBe("26");
    expect(correctedWeightKilograms("502", "10", "lb")).toBe("227.703");
    expect(correctedWeightKilograms("5.5", "10", "oz")).toBe("0.156");
    expect(correctedWeightKilograms("850", "10", "g")).toBe("0.85");
  });
  it("preserves exact canonical weight when changing only the date", () => {
    for (const original of ["227.703", "10.000", "0.001", "99999.999"]) {
      for (const unit of WEIGHT_UNITS) {
        const shown = weightDisplayInput(original, unit);
        expect(isUnchangedWeight(shown, original, unit)).toBe(true);
        const corrected = correctedWeightKilograms(shown, original, unit);
        expect(corrected).toBe(original);
        expect(isPatientWeightInputValid(corrected)).toBe(true);
      }
    }
  });
  it("applies new-entry limits only once the weight is edited", () => {
    // 0.03527 oz is how a stored gram reads; it is too fine for a new entry.
    expect(weightDisplayInput("0.001", "oz")).toBe("0.03527");
    expect(correctedWeightKilograms("0.03527", "10", "oz")).toBe("NaN");
    // The stored maximum reads slightly above the pound limit for new entries.
    expect(weightDisplayInput("99999.999", "lb")).toBe("220462.26");
    expect(correctedWeightKilograms("220462.26", "10", "lb")).toBe("NaN");
    expect(correctedWeightKilograms("0.002", "10", "lb")).toBe("NaN");

    expect(dialogSource).toMatch(
      /weightChoice\.switched\s+\|\|\s+isUnchangedWeight\(\s*weightInput,\s*weight\.weightKg,\s*weightChoice\.source,?\s*\)\s+\? \{ step: "any" \}\s+: weightEntryBounds\(\s*weightChoice\.unit,/,
    );
    expect(dialogSource).toContain("{...weightLimits}");
  });
  it("starts each correction in the clinic unit and labels the selected unit", () => {
    expect(dialogSource.match(/setEntryUnit\(/g)).toHaveLength(1);
    expect(dialogSource).toMatch(
      /onClick=\{\(\) => \{\s+weightChoice\.reset\(\);\s+setEntryUnit\(weightUnit\);/,
    );
    expect(dialogSource).toContain("Corrected weight ({weightChoice.unit})");
  });
  it("keeps metric inputs and empty values intact for validation", () => {
    expect(correctedWeightKilograms("12.500", "10", "kg")).toBe("12.500");
    expect(correctedWeightKilograms("", "10", "lb")).toBe("");
  });
});
