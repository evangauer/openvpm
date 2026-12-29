import { describe, expect, it, vi } from "vitest";
import {
  generateInvoicePdf,
  generateMedicalSummaryPdf,
  generatePrescriptionLabelPdf,
} from "../pdf";
import { createPdf, pdfText } from "../pdf-text";

describe("text for the built-in PDF fonts", () => {
  it.each([
    ["creatinine ≥ 1.6, BUN ≤30", "creatinine >= 1.6, BUN <=30"],
    ["normal → improving", "normal -> improving"],
    ["dose 5→3 mg", "dose 5 -> 3 mg"],
    ["↑ALT, appetite ↓", "(up) ALT, appetite (down)"],
    ["Eating ✓ Vomiting ✗", "Eating (yes) Vomiting (no)"],
    ["☐ NPO ☒ IV", "[ ] NPO [x] IV"],
    ["−5 % body weight", "-5 % body weight"],
    ["≈2 weeks", "~2 weeks"],
    ["5y ♀ DSH, 2y♂", "5y female DSH, 2y male"],
    ["TNFα, β-lactam, ω-3", "TNF alpha, beta-lactam, omega-3"],
    ["∆ bandage, √ weight", "delta bandage, (check) weight"],
    ["5 μg", "5 µg"],
  ])("keeps the meaning of %s", (text, expected) => {
    expect(pdfText(text)).toBe(expected);
  });

  it("never turns a dose or a count into another number", () => {
    expect(pdfText("Give ⅓ tablet")).toBe("Give 1/3 tablet");
    expect(pdfText("Give 1⅓ tablets")).toBe("Give 1 1/3 tablets");
    expect(pdfText("WBC 10⁶/µL")).toBe("WBC 10^6/µL");
    expect(pdfText("10⁻³ to 10¹⁰")).toBe("10^-3 to 10^10");
    expect(pdfText("SpO₂ 98 %, HCO₃⁻ 20")).toBe("SpO2 98 %, HCO3- 20");
  });

  it("prints prices with the clinic's own currency sign", () => {
    const yen = new Intl.NumberFormat("ja-JP", {
      style: "currency",
      currency: "JPY",
    }).format(1200);
    expect(pdfText(yen)).toBe("¥1,200");
    expect(pdfText("1\u202f200,50 €")).toBe("1 200,50 €");
    expect(pdfText("1\u00a0200,50\u00a0₴")).toBe("1\u00a0200,50\u00a0UAH");
  });

  it("leaves everything the fonts have as it is", () => {
    const printable =
      "Zoë Núñez's café – “naïve” £5 €6 ¥7 ½ ¼ ¾ m² 38.6 °C ±2 × µg • … ™ Œ ß\nnext line";
    expect(pdfText(printable)).toBe(printable);
  });

  it("drops only the accent from a letter the fonts lack", () => {
    expect(pdfText("Ștefan Țărănuș, Łukasz Dvořák")).toBe(
      "Stefan Taranus, Lukasz Dvorák",
    );
    // An accent typed as its own character is still the same letter.
    expect(pdfText("Zoe\u0308")).toBe("Zoë");
    expect(pdfText("c\u0304 food")).toBe("c food");
  });

  it("marks what it cannot write instead of leaving a gap", () => {
    expect(pdfText("Їжачок")).toBe("??????");
    expect(pdfText("Bella 🐾")).toBe("Bella ?");
    expect(pdfText("Done ✔\ufe0f")).toBe("Done (yes)");
  });

  it("keeps line breaks and drops invisible characters from pasted text", () => {
    expect(pdfText("Line one\vline two\u2028line three")).toBe(
      "Line one\nline two\nline three",
    );
    expect(pdfText("Ma\u200bple\ufeff ≥ 3")).toBe("Maple >= 3");
  });

  it("can be applied twice, because wrapped lines are written again", () => {
    const once = pdfText("↑ALT ≥ 3× → recheck ⅓ dose, Δ9-THC, № 5, 🐾");
    expect(pdfText(once)).toBe(once);
  });
});

describe("text for an embedded PDF font", () => {
  // Like many fonts with Cyrillic letters, this one has no symbols and no tab.
  const cyrillicFont = {
    isStandardFont: false,
    metadata: {
      characterToGlyph: (code: number) =>
        (code >= 0x20 && code < 0x7f) || (code >= 0x400 && code < 0x500)
          ? code
          : 0,
    },
  };

  it("keeps the letters the font has and writes out the rest", () => {
    const doc = createPdf();
    vi.spyOn(doc, "getFont").mockReturnValue(cyrillicFont as never);
    expect(doc.splitTextToSize("Їжачок: креатинін ≥ 1,6 ✓ 🐾", 500)).toEqual([
      "Їжачок: креатинін >= 1,6 (yes) ?",
    ]);
  });

  it("does not cut off a line at a tab", () => {
    const doc = createPdf();
    vi.spyOn(doc, "getFont").mockReturnValue(cyrillicFont as never);
    expect(doc.splitTextToSize("АЛТ\t42\nАСТ\t⅓", 500)).toEqual([
      "АЛТ        42",
      "АСТ        1/3",
    ]);
  });

  it("follows a change of font", () => {
    const doc = createPdf();
    expect(doc.splitTextToSize("Їжачок", 500)).toEqual(["??????"]);
    vi.spyOn(doc, "getFont").mockReturnValue(cyrillicFont as never);
    expect(doc.splitTextToSize("Їжачок", 500)).toEqual(["Їжачок"]);
  });
});

describe("generated PDFs", () => {
  const printed = (pdf: { output(): string }) => pdf.output();

  it("prints symbols in a record summary, in short fields and wrapped notes", () => {
    const pdf = printed(
      generateMedicalSummaryPdf({
        practiceName: "Sample Clinic",
        patientName: "Maple",
        species: "Canine",
        clientName: "Jordan Example",
        allergies: [],
        problems: [{ description: "Creatinine ≥ 1.6", status: "active" }],
        vaccinations: [],
        recentNotes: [{ date: "12/20/2026", objective: "BUN 42 (ref ≤ 30)" }],
        prescriptions: [],
      }),
    );
    expect(pdf).toContain("Creatinine >= 1.6");
    expect(pdf).toContain("BUN 42 \\(ref <= 30\\)");
  });

  it("prints a fraction of a tablet on a prescription label", () => {
    const pdf = printed(
      generatePrescriptionLabelPdf({
        practiceName: "Sample Clinic",
        patientName: "Maple",
        clientName: "Jordan Example",
        species: "Canine",
        medicationName: "Maropitant 16 mg",
        dosage: "⅓ tablet",
        frequency: "Every 24 hours",
        instructions: "Give ⅓ tablet with food",
        prescribedBy: "Dr. Example",
        startDate: "12/28/2026",
      }),
    );
    expect(pdf).toContain("1/3 tablet");
    expect(pdf).toContain("Give 1/3 tablet with food");
  });

  it("prints yen on an invoice", () => {
    const pdf = printed(
      generateInvoicePdf({
        practiceName: "Sample Clinic",
        clientName: "Jordan Example",
        invoiceDate: "2026/12/28",
        status: "sent",
        items: [
          { description: "Exam", quantity: 1, unitPrice: "￥1,200", total: "￥1,200" },
        ],
        subtotal: "￥1,200",
        tax: "￥120",
        total: "￥1,320",
        paidAmount: "￥0",
        adjustedAmount: "￥0",
        balanceDue: "￥1,320",
      }),
    );
    expect(pdf).toContain("(¥1,320) Tj");
    expect(pdf).not.toContain("ÿå");
  });

  it("measures the text it prints", () => {
    const doc = createPdf();
    expect(doc.getTextWidth("≥")).toBe(doc.getTextWidth(">="));
  });
});
