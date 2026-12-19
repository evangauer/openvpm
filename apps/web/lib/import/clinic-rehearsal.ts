import {
  csvToClientRecords,
  csvToPatientRecords,
  csvToSoapNoteRecords,
  csvToVaccinationRecords,
  type ParseResult,
  type PatientImportRecord,
  type SoapNoteImportRecord,
} from "@/lib/csv/import";
import { normalizeRow, normalizeKey, parseCsv } from "@/lib/csv/parse";
import { rowsToCsv } from "@/lib/csv/serialize";
import { IMPORT_MAX_ROWS, isImportCsvSizeValid } from "./policy";

export const sheets = {
  clients: ["Owners", "Client ID,First Name,Last Name,Email"],
  patients: [
    "Patients",
    "Client ID,Patient ID,Patient Name,Species,Date of Birth,Microchip",
  ],
  vaccinations: ["Vaccinations", "Patient ID,Vaccine Name,Date Given"],
  notes: [
    "Visit notes",
    "Patient ID,Visit Date,Subjective,Objective,Assessment,Plan",
  ],
  wellness: [
    "Active wellness plans",
    "Enrollment ID,Patient ID,Plan,Interval,Amount",
  ],
  balances: ["Open balances", "Client ID,Balance"],
} as const;
export type Sheet = keyof typeof sheets;
export const sheetKeys = Object.keys(sheets) as Sheet[];
export const controls = {
  monthly: "Monthly charges",
  annual: "Annual charges",
  balances: "Open balance total",
};
type Control = keyof typeof controls;
export type SourceTotals = Partial<Record<Control, string>>;
export type Entries = Partial<
  Record<Sheet, { csv?: string; expected?: string }>
>;
type Issue = { row: number | null; reason: string };
type Summary = {
  sheet: Sheet;
  rows: number;
  matched: number;
  expected: number | null;
  issues: Issue[];
};
const fold = (v?: string) => v?.trim().toLowerCase().replace(/\s+/g, " ") ?? "";
function cents(value?: string) {
  if (!value || !/^\d{1,12}(?:\.\d{1,2})?$/.test(value.trim())) return null;
  const [whole, decimal = ""] = value.trim().split(".");
  return Number(whole) * 100 + Number(decimal.padEnd(2, "0"));
}

// A collision invalidates every participant, including the first row.
function index<T>(rows: T[], key: (row: T) => string | undefined) {
  const map = new Map<string, T | null>();
  for (const row of rows) {
    const k = key(row);
    if (k) map.set(k, map.has(k) ? null : row);
  }
  return map;
}
function review(summary: Summary, row: number | null, reason: string) {
  summary.issues.push({ row, reason });
}
function inspect<T>(
  entries: Entries,
  sheet: Sheet,
  parser: (csv: string) => ParseResult<T>,
) {
  const { csv, expected } = entries[sheet] ?? {};
  const summary: Summary = {
    sheet,
    rows: 0,
    matched: 0,
    expected: expected && /^\d{1,7}$/.test(expected) ? Number(expected) : null,
    issues: [],
  };
  const rows: { record: T; row: number }[] = [];
  if (summary.expected === null)
    review(summary, null, "Enter the source row count.");
  if (!csv) {
    if (
      summary.expected !== 0 ||
      sheet === "clients" ||
      sheet === "patients" ||
      csv === ""
    )
      review(summary, null, "Choose a nonempty CSV file.");
    return { summary, rows };
  }
  if (!isImportCsvSizeValid(csv)) {
    review(summary, null, "Split files larger than 5 MB.");
    return { summary, rows };
  }
  const parsed = parseCsv(csv);
  summary.rows = parsed.rows.length;
  if (
    parsed.errors.length ||
    !summary.rows ||
    summary.rows > IMPORT_MAX_ROWS ||
    csv.includes("\u0000")
  ) {
    review(
      summary,
      null,
      "Check CSV formatting, headings and the 1–10,000 row limit.",
    );
    return { summary, rows };
  }
  if (summary.expected !== null && summary.rows !== summary.expected)
    review(summary, null, "Row count differs from the source.");
  const valid = parser(csv);
  const seen = new Set<number>();
  valid.records.forEach((record, i) => {
    const row = valid.sourceRows?.[i] ?? i + 1;
    rows.push({ record, row });
    seen.add(row);
  });
  // Parser errors may include private source values. Only return row positions.
  if (valid.errors.length && !valid.sourceRows)
    review(summary, null, "Check the required columns against the template.");
  else
    for (let row = 1; row <= summary.rows; row++) {
      if (!seen.has(row))
        review(
          summary,
          row,
          "Check required values and formats in the import preview.",
        );
    }
  return { summary, rows };
}
function financial(sheet: "wellness" | "balances") {
  return (csv: string) => {
    const parsed = parseCsv(csv);
    const headers = parsed.headers.map(normalizeKey);
    if (
      !sheets[sheet][1]
        .split(",")
        .every((h) => headers.includes(normalizeKey(h)))
    )
      return { records: [], errors: ["columns"] };
    return { records: parsed.rows.map(normalizeRow), errors: [] };
  };
}

/** Local source-file reconciliation only. No target writes, identifiers or free text in the report. */
export function rehearseClinic(entries: Entries, totals: SourceTotals) {
  const clients = inspect(entries, "clients", csvToClientRecords);
  const patients = inspect(entries, "patients", csvToPatientRecords);
  const vaccinations = inspect(
    entries,
    "vaccinations",
    csvToVaccinationRecords,
  );
  const notes = inspect(entries, "notes", csvToSoapNoteRecords);
  const wellness = inspect(entries, "wellness", financial("wellness"));
  const balances = inspect(entries, "balances", financial("balances"));
  const byClient = index(clients.rows, (r) => r.record.externalClientId);
  const byEmail = index(clients.rows, (r) => fold(r.record.email));
  const acceptedOwners = new Set<number>();
  for (const { record: c, row } of clients.rows) {
    if (
      (c.externalClientId && !byClient.get(c.externalClientId)) ||
      (c.email && !byEmail.get(fold(c.email)))
    )
      review(
        clients.summary,
        row,
        "Duplicate owner ID or shared email. Confirm ownership.",
      );
    else acceptedOwners.add(row);
  }
  clients.summary.matched = acceptedOwners.size;
  function owner(
    r: Pick<PatientImportRecord, "externalClientId" | "clientEmail">,
  ) {
    const match = r.externalClientId
      ? byClient.get(r.externalClientId)
      : byEmail.get(fold(r.clientEmail));
    if (
      !match ||
      !acceptedOwners.has(match.row) ||
      (r.clientEmail && byEmail.get(fold(r.clientEmail)) !== match)
    )
      return;
    return match.row;
  }
  const pets = patients.rows.map((r) => ({ ...r, owner: owner(r.record) }));
  const byPet = index(pets, (p) => p.record.externalPatientId);
  const byChip = index(pets, (p) => fold(p.record.microchipNumber));
  const byName = index(pets, (p) =>
    p.owner ? p.owner + "|" + fold(p.record.name) : undefined,
  );
  const acceptedPets = new Set<number>();
  for (const p of pets) {
    const r = p.record;
    if (!p.owner)
      review(
        patients.summary,
        p.row,
        "Missing, ambiguous or conflicting owner.",
      );
    else if (
      (r.externalPatientId && !byPet.get(r.externalPatientId)) ||
      (r.microchipNumber && !byChip.get(fold(r.microchipNumber))) ||
      !byName.get(p.owner + "|" + fold(r.name))
    )
      review(
        patients.summary,
        p.row,
        "Review duplicate patient ID, microchip or same-name patient with this owner.",
      );
    else acceptedPets.add(p.row);
  }
  patients.summary.matched = acceptedPets.size;
  function pet(
    r: Pick<
      SoapNoteImportRecord,
      "externalPatientId" | "patientName" | "clientEmail" | "externalClientId"
    >,
  ) {
    const o = owner(r);
    const p = r.externalPatientId
      ? byPet.get(r.externalPatientId)
      : byName.get(o + "|" + fold(r.patientName));
    return (
      p &&
      acceptedPets.has(p.row) &&
      (!(r.clientEmail || r.externalClientId) || o === p.owner) &&
      (!r.patientName || fold(r.patientName) === fold(p.record.name)) &&
      p.row
    );
  }
  for (const group of [vaccinations, notes]) {
    const linked = group.rows.map(({ record, row }) => {
      const {
        externalPatientId,
        externalClientId,
        clientEmail,
        patientName,
        ...content
      } = record;
      const patient = pet({
        externalPatientId,
        externalClientId,
        clientEmail,
        patientName,
      });
      return {
        row,
        key: patient ? JSON.stringify([patient, content]) : undefined,
      };
    });
    const history = index(linked, (item) => item.key);
    for (const { key, row } of linked) {
      if (key && history.get(key)) group.summary.matched++;
      else if (key)
        review(
          group.summary,
          row,
          "Repeated history for this patient. Check the original record.",
        );
      else
        review(
          group.summary,
          row,
          "Patient reference is missing, ambiguous or inconsistent.",
        );
    }
  }
  const amounts = { monthly: 0, annual: 0, balances: 0 };
  const enrollments = index(wellness.rows, (r) => r.record.enrollmentid);
  const accounts = index(balances.rows, (r) => r.record.clientid);
  for (const { record: r, row } of wellness.rows) {
    const amount = cents(r.amount);
    const interval = fold(r.interval);
    if (
      !r.enrollmentid ||
      !enrollments.get(r.enrollmentid) ||
      !r.plan ||
      !r.patientid ||
      !pet({ externalPatientId: r.patientid, externalClientId: r.clientid }) ||
      (interval !== "monthly" && interval !== "annual") ||
      amount === null ||
      amount === 0 ||
      !Number.isSafeInteger(amounts[interval] + amount)
    ) {
      review(
        wellness.summary,
        row,
        "Check the unique enrollment, patient ID, plan, interval and positive amount.",
      );
    } else {
      amounts[interval] += amount;
      wellness.summary.matched++;
    }
  }
  for (const { record: r, row } of balances.rows) {
    const amount = cents(r.balance);
    if (
      !r.clientid ||
      !accounts.get(r.clientid) ||
      !owner({ externalClientId: r.clientid }) ||
      amount === null ||
      !Number.isSafeInteger(amounts.balances + amount)
    )
      review(
        balances.summary,
        row,
        "Use one row per matched owner with a nonnegative balance.",
      );
    else {
      amounts.balances += amount;
      balances.summary.matched++;
    }
  }
  const expectedAmounts: Record<Control, number | null> = {
    monthly: null,
    annual: null,
    balances: null,
  };
  for (const key of Object.keys(controls) as Control[]) {
    const group = key === "balances" ? balances : wellness;
    const expected =
      group.summary.expected === 0 && !group.summary.rows && !totals[key]
        ? 0
        : cents(totals[key]);
    expectedAmounts[key] = expected;
    if (expected === null || expected !== amounts[key])
      review(
        group.summary,
        null,
        controls[key] + " must match the source total.",
      );
  }
  const summaries = [
    clients,
    patients,
    vaccinations,
    notes,
    wellness,
    balances,
  ].map((g) => g.summary);
  return {
    summaries,
    amounts,
    expectedAmounts,
    ready: summaries.every(
      (s) => s.issues.length === 0 && s.rows === s.matched,
    ),
  };
}
export function reportCsv(report: ReturnType<typeof rehearseClinic>) {
  return rowsToCsv([
    [
      "Source check",
      "Expected rows",
      "File rows",
      "Matched rows",
      "Data row",
      "Review",
    ],
    ...report.summaries.flatMap((s) => [
      [
        sheets[s.sheet][0],
        s.expected,
        s.rows,
        s.matched,
        null,
        s.issues.length ? "Review" : "Checked",
      ],
      ...s.issues.map((i) => [
        sheets[s.sheet][0],
        null,
        null,
        null,
        i.row,
        i.reason,
      ]),
    ]),
    [],
    ["Reconciliation", "Source amount", "Matched amount", "Result"],
    ...Object.entries(report.amounts).map(([key, value]) => {
      const target = report.expectedAmounts[key as Control];
      return [
        controls[key as Control],
        target === null ? null : (target / 100).toFixed(2),
        (value / 100).toFixed(2),
        target === value ? "Equal" : "Review",
      ];
    }),
  ]);
}
