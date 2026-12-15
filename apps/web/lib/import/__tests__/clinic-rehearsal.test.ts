import { describe, expect, it } from "vitest";
import {
  rehearseClinic,
  reportCsv,
  sheets,
  type Entries,
  type Sheet,
} from "../clinic-rehearsal";

function file(key: Sheet, lines: string[]) {
  return {
    expected: String(lines.length),
    csv: [sheets[key][1], ...lines].join("\n"),
  };
}
function batch(n = 1) {
  const rows = (make: (i: number) => string) =>
    Array.from({ length: n }, (_, i) => make(i));
  return {
    clients: file(
      "clients",
      rows((i) => `c${i},Synthetic,Owner${i},owner${i}@example.invalid`),
    ),
    patients: file(
      "patients",
      rows((i) => `c${i},p${i},Pet,dog,2020-02-01,chip${i}`),
    ),
    vaccinations: file(
      "vaccinations",
      rows((i) => `p${i},Test,2022-02-01`),
    ),
    notes: file(
      "notes",
      rows((i) => `p${i},2022-02-01,"Confidential, history",,,`),
    ),
    wellness: file(
      "wellness",
      rows((i) => `e${i},p${i},Tier,monthly,10.01`),
    ),
    balances: file(
      "balances",
      rows((i) => `c${i},0.11`),
    ),
  };
}
const totals = { monthly: "10.01", annual: "0", balances: "0.11" };
describe("clinic source rehearsal", () => {
  it("reconciles 1,000 enrollments and per-owner balances exactly without exporting private fields", () => {
    const report = rehearseClinic(batch(1000), {
      monthly: "10010",
      annual: "0",
      balances: "110",
    });
    expect(report.summaries.map((s) => s.issues.slice(0, 1))).toEqual([
      [],
      [],
      [],
      [],
      [],
      [],
    ]);
    expect(report.ready).toBe(true);
    expect(report.amounts).toEqual({
      monthly: 1001000,
      annual: 0,
      balances: 11000,
    });
    expect(reportCsv(report)).not.toMatch(
      /Confidential|Synthetic|chip|@example/,
    );
  });
  it("quarantines all duplicate owners and dependent history", () => {
    const input = batch(2);
    input.clients.csv = input.clients.csv.replace("owner1@", "OWNER0@");
    const report = rehearseClinic(input, totals);
    expect(report.summaries.map((s) => s.matched)).toEqual([0, 0, 0, 0, 0, 0]);
    expect(report.summaries[0]?.issues.map((i) => i.row)).toEqual([1, 2]);
  });
  it.each([
    ["p1", "p0"],
    ["chip1", "chip0"],
    ["c1", "c0"],
  ])("flags ambiguous patients for %s", (from, to) => {
    const input = batch(2);
    input.patients.csv = input.patients.csv.replace(from, to);
    const report = rehearseClinic(input, totals);
    expect(report.summaries[1]?.matched).toBe(0);
    expect(report.summaries[3]?.matched).toBe(0);
  });
  it("does not resolve conflicting ID, owner and name combinations", () => {
    const input = batch(2);
    input.notes = {
      expected: "2",
      csv: "Patient ID,Client ID,Name,Date,Notes\np0,c1,Pet,2022-02-01,note\np0,c0,Wrong,2022-02-01,note",
    };
    expect(rehearseClinic(input, totals).summaries[3]?.matched).toBe(0);
  });
  it("counts invalid rows once and preserves the original positions", () => {
    const input = batch(3);
    input.notes.csv = input.notes.csv
      .replace("2022-02-01", "invalid")
      .replace("p2,", "missing,");
    const report = rehearseClinic(input, totals);
    expect(report.summaries[3]?.issues.map((i) => i.row)).toEqual([1, 3]);
    expect(report.summaries[3]?.matched).toBe(1);
  });
  it("requires an explicit zero for omitted categories and counts from the source", () => {
    const { clients, patients } = batch();
    const input: Entries = { clients, patients };
    expect(rehearseClinic(input, {}).ready).toBe(false);
    for (const key of [
      "vaccinations",
      "notes",
      "wellness",
      "balances",
    ] as const)
      input[key] = { expected: "0" };
    expect(rehearseClinic(input, {}).ready).toBe(true);
    input.patients = { ...patients, expected: "2" };
    expect(rehearseClinic(input, {}).ready).toBe(false);
  });
  it("rejects incomplete or malformed files without including submitted values", () => {
    const input = batch();
    input.clients.csv = "private,private\nowner,private";
    const result = rehearseClinic(input, totals);
    expect(result.ready).toBe(false);
    expect(reportCsv(result)).not.toContain("private");
  });
  it.each(["-1", "1e2", "1.233", "NaN", ""])(
    "rejects ambiguous money %s",
    (amount) => {
      const input = batch();
      input.balances = file("balances", ["c0," + amount]);
      expect(rehearseClinic(input, { ...totals, balances: "0" }).ready).toBe(
        false,
      );
    },
  );
  it("separates annual from monthly, refuses incorrect totals and repeated IDs", () => {
    const input = batch();
    input.wellness.csv = input.wellness.csv.replace("monthly", "annual");
    expect(rehearseClinic(input, totals).ready).toBe(false);
    expect(
      rehearseClinic(input, { ...totals, annual: "10.01", monthly: "0" }).ready,
    ).toBe(true);
    input.wellness = file("wellness", [
      "e,p0,Tier,monthly,5",
      "e,p0,Tier,monthly,5.01",
    ]);
    expect(rehearseClinic(input, totals).summaries[4]?.matched).toBe(0);
  });
});

it("flags repeated history even when an owner reference replaces the patient ID", () => {
  const input = batch();
  input.notes = {
    expected: "2",
    csv: "Patient ID,Client ID,Name,Date,Notes\np0,,,2022-02-01,note\n,c0,Pet,2022-02-01,note",
  };
  const summary = rehearseClinic(input, totals).summaries[3]!;
  expect(summary.matched).toBe(0);
  expect(summary.issues.map((i) => i.reason)).toEqual([
    expect.stringContaining("Repeated"),
    expect.stringContaining("Repeated"),
  ]);
});
