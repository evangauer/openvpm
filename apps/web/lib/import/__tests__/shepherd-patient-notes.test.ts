import { describe, expect, it } from "vitest";
import { classifyShepherdHeaders } from "../shepherd-bundle";
import {
  planShepherdPatientNotes,
  shepherdNoteCoverage,
} from "../shepherd-patient-notes";

const note = {
  Id: "synthetic-source",
  PatientId: "synthetic-patient",
  Note: "Synthetic text",
  DateCreated: "2023-01-02T10:45:00-05:00",
  CreatedByUserId: "synthetic-author",
  IsDeleted: "0",
};
const link = { PatientId: note.PatientId, ClientId: "synthetic-owner" };
const bundle = { patient_note: [note], client_patient: [link] };

describe("Shepherd standalone note review", () => {
  it("reports only counts and accounts for every source row", () => {
    expect(classifyShepherdHeaders(Object.keys(note))).toEqual({
      status: "matched",
      kind: "patient_note",
    });
    expect(classifyShepherdHeaders([...Object.keys(note), "SoapId"])).toEqual({
      status: "unknown",
    });
    expect(
      shepherdNoteCoverage({
        ...bundle,
        patient_note: [
          note,
          { ...note, Id: "duplicate" },
          { ...note, Id: "duplicate" },
          { ...note, Id: "deleted", IsDeleted: "true" },
          { ...note, Id: "unknown", IsDeleted: "" },
          { ...note, Id: "empty", Note: " " },
          { ...note, Id: "time", DateCreated: "2020-02-31" },
          { ...note, Id: "missing", PatientId: "missing" },
        ],
      }),
    ).toEqual({
      sourceRows: 8,
      deleted: 1,
      invalidIdentity: 2,
      invalidSource: 3,
      unresolvedOwner: 1,
      needsReview: 1,
      approved: 0,
      excluded: 0,
    });
  });

  it("requires an exact source review and a single owner", () => {
    const [row] = planShepherdPatientNotes(bundle);
    if (row?.status !== "needsReview")
      throw new Error("Expected private review");
    const reviews = new Map([
      [row.id, { decision: "chart" as const, digest: row.digest }],
    ]);
    expect(planShepherdPatientNotes(bundle, reviews)[0]).toMatchObject({
      status: "approved",
      createdAt: new Date("2023-01-02T15:45:00Z"),
      content: expect.stringContaining("synthetic-author"),
    });
    for (const changed of [
      { Note: "New" },
      { CreatedByUserId: "changed" },
      { DateCreated: "2023-01-03T10:45:00Z" },
    ]) {
      expect(
        shepherdNoteCoverage(
          { ...bundle, patient_note: [{ ...note, ...changed }] },
          reviews,
        ).needsReview,
      ).toBe(1);
    }
    const other = { ...link, ClientId: "other" };
    expect(
      shepherdNoteCoverage({ ...bundle, client_patient: [other] }, reviews)
        .needsReview,
    ).toBe(1);
    expect(
      shepherdNoteCoverage(
        { ...bundle, client_patient: [link, other] },
        reviews,
      ).unresolvedOwner,
    ).toBe(1);
    expect(
      shepherdNoteCoverage(
        bundle,
        new Map([[row.id, { decision: "exclude", digest: row.digest }]]),
      ).excluded,
    ).toBe(1);
  });

  it("requires explicit time offsets and matching source clinic links", () => {
    const local = {
      ...bundle,
      patient_note: [
        {
          ...note,
          ClinicId: "source",
          GroupId: "group",
          DateCreated: "2023-01-02 10:45:00.123",
        },
      ],
      client_patient: [{ ...link, ClinicId: "source", GroupId: "group" }],
    };
    const [row] = planShepherdPatientNotes(local);
    if (row?.status !== "needsReview") throw new Error("Expected review");
    const review = { decision: "chart" as const, digest: row.digest };
    expect(
      shepherdNoteCoverage(local, new Map([[row.id, review]])).needsReview,
    ).toBe(1);
    const reviewed = new Map([
      [row.id, { ...review, sourceUtcOffset: "-05:00" }],
    ]);
    expect(planShepherdPatientNotes(local, reviewed)[0]).toMatchObject({
      createdAt: new Date("2023-01-02T15:45:00.123Z"),
    });
    for (const change of [{ ClinicId: "other" }, { IsDeleted: "true" }]) {
      expect(
        shepherdNoteCoverage(
          {
            ...local,
            client_patient: [{ ...local.client_patient[0], ...change }],
          },
          reviewed,
        ).unresolvedOwner,
      ).toBe(1);
    }
  });

  it("requires separately reviewed plain text for markup", () => {
    const rich = {
      ...bundle,
      patient_note: [{ ...note, Note: "<p>Synthetic text</p>" }],
    };
    const [row] = planShepherdPatientNotes(rich);
    if (row?.status !== "needsReview")
      throw new Error("Expected private review");
    const review = { decision: "chart" as const, digest: row.digest };
    expect(
      shepherdNoteCoverage(rich, new Map([[row.id, review]])).needsReview,
    ).toBe(1);
    expect(
      shepherdNoteCoverage(
        rich,
        new Map([[row.id, { ...review, reviewedPlainText: note.Note }]]),
      ).approved,
    ).toBe(1);
  });
});
