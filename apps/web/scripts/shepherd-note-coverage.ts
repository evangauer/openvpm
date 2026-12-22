import { readFileSync } from "node:fs";
import { normalizeKey, parseCsv } from "../lib/csv/parse";
import {
  classifyShepherdHeaders,
  type ShepherdTableKind,
} from "../lib/import/shepherd-bundle";
import { shepherdNoteCoverage } from "../lib/import/shepherd-patient-notes";

function table(path: string, kind: ShepherdTableKind) {
  const { headers, rows, errors } = parseCsv(readFileSync(path, "utf8"));
  const classification = classifyShepherdHeaders(headers);
  if (
    errors.length ||
    new Set(headers.map(normalizeKey)).size !== headers.length ||
    classification.status !== "matched" ||
    classification.kind !== kind
  ) {
    throw new Error("Unexpected table");
  }
  return rows;
}

try {
  const [, , notes, owners] = process.argv;
  if (process.argv.length !== 4 || !notes || !owners)
    throw new Error("Missing tables");
  console.log(
    JSON.stringify(
      shepherdNoteCoverage({
        patient_note: table(notes, "patient_note"),
        client_patient: table(owners, "client_patient"),
      }),
    ),
  );
} catch {
  console.error(
    "Expected valid PatientNote and ClientPatient CSV files, in that order.",
  );
  process.exitCode = 1;
}
