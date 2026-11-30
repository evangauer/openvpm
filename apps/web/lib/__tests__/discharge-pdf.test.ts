import { describe, expect, it } from "vitest";
import {
  generateDischargeInstructions,
  generateVaccinationCertificatePdf,
} from "../pdf";
import {
  ownerAftercareSnapshotSchema,
  aftercarePdfData,
  ownerFollowUpText,
} from "../owner-documents/snapshot";

const snapshot = {
  formatVersion: 1 as const,
  practiceName:
    "Synthetic Long Veterinary Clinic for Small Animals and Community Care",
  practicePhone: "555-0100",
  practiceEmail: "clinic@example.invalid",
  patientName: "Maple Fictional",
  species: "canine",
  clientName: "Casey Fictional",
  visitAt: "2026-11-01T16:00:00.000Z",
  timezone: "America/New_York",
  clinicalFinalizedAt: "2026-11-01T17:00:00.000Z",
  clinicalFinalizerName: "Dr Synthetic Reviewer",
  diagnosis: "Synthetic assessment",
  instructions: ["Synthetic reviewed instructions"],
  warningSigns: "Call the fictional clinic",
  medications: [],
  followUpDate: null,
  followUpNotes: null,
};
describe("frozen owner aftercare and complete discharge PDF", () => {
  it("preserves the clinic contact for email-only clinics in the downloaded artifact", () => {
    const data = aftercarePdfData({
      ...snapshot,
      practicePhone: null,
      practiceEmail: "care@example.invalid",
    });
    expect(data.practiceEmail).toBe("care@example.invalid");
    const doc = generateDischargeInstructions(data);
    expect(doc.output()).toContain("Clinic email: care@example.invalid");
  });
  it("retains scheduled, needed and absent follow-up without inventing dates", () => {
    expect(
      ownerFollowUpText(
        {
          followUpScheduledAt: "2026-12-03T19:05:00.000Z",
          followUpDisposition: "scheduled",
          followUpDueDate: null,
        },
        "America/New_York",
      ),
    ).toBe("December 3, 2026 at 2:05 PM (America/New_York)");
    expect(
      ownerFollowUpText(
        {
          followUpScheduledAt: null,
          followUpDisposition: "needed",
          followUpDueDate: "2026-12-04",
        },
        null,
      ),
    ).toBe("Needed by 2026-12-04");
    expect(
      ownerFollowUpText(
        {
          followUpScheduledAt: null,
          followUpDisposition: "none",
          followUpDueDate: null,
        },
        null,
      ),
    ).toBeNull();
  });
  it("accepts all valid maximum diagnosis and short-line instruction content", () => {
    expect(
      ownerAftercareSnapshotSchema.parse({
        ...snapshot,
        diagnosis: "a".repeat(5000),
        instructions: Array.from({ length: 2000 }, () => "a"),
      }),
    ).toBeTruthy();
    expect(
      ownerAftercareSnapshotSchema.safeParse({
        ...snapshot,
        internalNotes: "Private",
      }).success,
    ).toBe(false);
    expect(aftercarePdfData(snapshot).visitDate).toContain("America/New_York");
  });
  it("retains terminal content and repeated identity across pages without text crossing the footer", () => {
    const long =
      "Synthetic paragraph that needs wrapping, with complete instructions and no hidden truncation. ".repeat(
        110,
      );
    const doc = generateDischargeInstructions({
      ...aftercarePdfData(snapshot),
      publicationLabel: "Shared version 7",
      diagnosis: long,
      medications: [
        {
          name: "Fictional medicine",
          dosage: "Reviewed directions",
          frequency: "Reviewed schedule",
          instructions: long + " MEDICATION-END",
        },
      ],
      instructions: [long + " INSTRUCTIONS-END"],
      restrictions: [long + " RESTRICTIONS-END"],
      followUpNotes: long + " FOLLOWUP-END",
      emergencyNotes: long + " WARNING-END",
    });
    expect(doc.getNumberOfPages()).toBeGreaterThan(8);
    const pages = (doc.internal as unknown as { pages: string[][] }).pages;
    const all = pages
      .slice(1)
      .map((p) => p.join("\n"))
      .join("\n");
    for (const sentinel of [
      "MEDICATION-END",
      "INSTRUCTIONS-END",
      "RESTRICTIONS-END",
      "FOLLOWUP-END",
      "WARNING-END",
    ])
      expect(all).toContain(sentinel);
    pages.slice(1).forEach((page, index) => {
      const content = page.join("\n");
      expect(content).toContain("Maple Fictional");
      expect(content).toContain("Casey Fictional");
      expect(content).toContain("Shared version 7");
      expect(content).toContain(
        `Page ${index + 1} of ${doc.getNumberOfPages()}`,
      );
      expect(content).toContain("Clinic: 555-0100");
      // jsPDF emits absolute text positions in points from the page bottom.
      for (const match of content.matchAll(/([\d.]+) ([\d.]+) Td/g))
        expect(Number(match[2])).toBeGreaterThanOrEqual(50);
    });
  });
  it("normalizes multiline identities so valid long names cannot push body content below the page", () => {
    const repeated = "C\n".repeat(120).trim();
    const discharge = generateDischargeInstructions({
      ...aftercarePdfData(snapshot),
      practiceName: repeated,
      patientName: "P\n".repeat(120).trim(),
      clientName: "O\n".repeat(120).trim(),
      instructions: Array.from(
        { length: 100 },
        (_, index) => `Synthetic instruction ${index + 1}`,
      ),
      followUpNotes: "TERMINAL-REVIEWED-FOLLOWUP",
    });
    const vaccine = generateVaccinationCertificatePdf({
      practiceName: repeated,
      patientName: "Maple Fictional",
      species: "canine",
      clientName: "Casey Fictional",
      practiceAddress: "Fictional\nAddress",
      vaccineName: "Fictional preventive vaccine ".repeat(8).trim(),
      administeredAt: "2026-11-30",
      lotNumber: "TERMINAL-LOT",
    });
    expect(discharge.getNumberOfPages()).toBeLessThan(8);
    expect(vaccine.getNumberOfPages()).toBe(1);
    expect(discharge.output()).toContain("TERMINAL-REVIEWED-FOLLOWUP");
    expect(vaccine.output()).toContain("TERMINAL-LOT");
    for (const doc of [discharge, vaccine]) {
      const pages = (doc.internal as unknown as { pages: string[][] }).pages;
      for (const page of pages.slice(1)) {
        for (const position of page
          .join("\n")
          .matchAll(/(-?[\d.]+) (-?[\d.]+) Td/g)) {
          expect(Number(position[2])).toBeGreaterThanOrEqual(25);
          expect(Number(position[2])).toBeLessThanOrEqual(800);
        }
      }
    }
  });

  it.each([500, 281])(
    "paginates maximum valid vaccination identities and the closing note (address %i)",
    (addressLength) => {
      const doc = generateVaccinationCertificatePdf({
        practiceName: "W".repeat(255),
        practiceAddress: "W".repeat(addressLength),
        practiceEmail: `${"e".repeat(64)}@${"d".repeat(60)}.${"d".repeat(60)}.${"d".repeat(60)}`,
        patientName: "P".repeat(128),
        breed: "B".repeat(128),
        color: "C".repeat(64),
        clientName: `${"O".repeat(128)} ${"N".repeat(128)}`,
        species: "canine",
        vaccineName: "W".repeat(255),
        manufacturer: "M".repeat(128),
        lotNumber: "L".repeat(64),
        administeredAt: "2026-11-30",
        nextDueDate: "2027-11-30",
      });
      expect(doc.getNumberOfPages()).toBeGreaterThan(1);
      const pages = (
        doc.internal as unknown as { pages: string[][] }
      ).pages.slice(1);
      expect(pages.at(-1)!.join("\n")).toContain("This certificate reflects");
      for (const page of pages) {
        const content = page.join("\n");
        if (content.includes("(Vaccination Record)"))
          expect(content).toContain("(Vaccine:)");
        for (const text of content.matchAll(/BT([\s\S]*?)ET/g)) {
          if (/Generated on|Page \d+ of/.test(text[1]!)) continue;
          const position = /(-?[\d.]+) (-?[\d.]+) Td/.exec(text[1]!);
          if (position) expect(Number(position[2])).toBeGreaterThanOrEqual(56);
        }
      }
    },
  );
});
