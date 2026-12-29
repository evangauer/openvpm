import { describe, expect, it } from "vitest";
import { generatePrescriptionLabelPdf, type PrescriptionLabelData } from "../pdf";

const label: PrescriptionLabelData = {
  practiceName: "Sample Clinic",
  practicePhone: "(555) 010-0142",
  patientName: "Maple",
  clientName: "Jordan Example",
  species: "Canine",
  medicationName: "Maropitant 16 mg",
  dosage: "1 tablet",
  frequency: "Every 24 hours",
  instructions: "Give with food.",
  prescribedBy: "Dr. Example",
  startDate: "12/28/2026",
  quantity: "4",
  refillsRemaining: 0,
};

/** Every piece of printed text with its position in mm from the top left. */
function printedText(doc: ReturnType<typeof generatePrescriptionLabelPdf>) {
  const pages = doc.internal.pages as unknown as string[][];
  return pages.slice(1).flatMap((page, index) =>
    [...page.join("\n").matchAll(/([\d.]+) ([\d.]+) Td\n\((.*)\) Tj/g)].map(
      ([, x, y, text]) => ({
        label: index + 1,
        x: Number(x) / doc.internal.scaleFactor,
        y:
          doc.internal.pageSize.getHeight() -
          Number(y) / doc.internal.scaleFactor,
        text: text!.replace(/\\([()\\])/g, "$1"),
      }),
    ),
  );
}

describe("prescription label", () => {
  it("fits standard 4 x 2 inch label stock", () => {
    const doc = generatePrescriptionLabelPdf(label);
    expect(doc.internal.pageSize.getWidth() / 25.4).toBeCloseTo(4);
    expect(doc.internal.pageSize.getHeight() / 25.4).toBeCloseTo(2);
    expect(doc.getNumberOfPages()).toBe(1);
  });

  it("keeps every word of long names and directions on the labels", () => {
    const words = Array.from({ length: 160 }, (_, i) => `word${i}`);
    const doc = generatePrescriptionLabelPdf({
      ...label,
      practiceName:
        "Sample Creek Veterinary Clinic and Animal Wellness Center of Greater Springfield",
      patientName: "Maximilian von Barkington III",
      clientName: "Alexandra Featherstonehaugh-Montgomery",
      medicationName:
        "Amoxicillin and clavulanate potassium chewable tablets 62.5 mg",
      instructions: words.join(" "),
    });
    const printed = printedText(doc);
    const all = printed.map((line) => line.text).join(" ");

    expect(doc.getNumberOfPages()).toBeGreaterThan(1);
    for (const word of words) expect(all.split(/\s+/)).toContain(word);
    expect(all).toContain("Greater Springfield");
    expect(all).toContain("Owner: Alexandra Featherstonehaugh-Montgomery");
    expect(all).toContain("Prescribed by: Dr. Example");
    expect(all).toContain("Qty: 4   |   Refills: 0");

    const width = doc.internal.pageSize.getWidth();
    const height = doc.internal.pageSize.getHeight();
    for (const line of printed) {
      expect(line.x).toBeGreaterThanOrEqual(3.9);
      expect(line.x).toBeLessThan(width);
      expect(line.y).toBeLessThanOrEqual(height - 2);
    }
  });

  it("says on both labels that the directions continue", () => {
    const printed = printedText(
      generatePrescriptionLabelPdf({
        ...label,
        instructions: "Give with food. ".repeat(60),
      }),
    );
    const first = printed.filter((line) => line.label === 1);
    const second = printed.filter((line) => line.label === 2);
    expect(first.at(-1)!.text).toBe("Continued on next label");
    expect(second[0]!.text).toBe("Maple, Maropitant 16 mg (continued)");
  });
});
