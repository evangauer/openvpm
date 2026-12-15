import { createHash } from "node:crypto";
import { z } from "zod";
import { normalizeKey } from "@/lib/csv/parse";
import { PATIENT_NOTE_MAX_LENGTH } from "@/lib/records/patient-note-policy";
import type { ShepherdBundleRows } from "./shepherd-core-adapter";
import type { ShepherdRawRow } from "./shepherd-bundle";

function normalize(row: ShepherdRawRow) {
  const fields: Record<string, string> = Object.create(null);
  for (const [key, value] of Object.entries(row)) {
    const name = normalizeKey(key);
    if (name in fields) throw new Error("Ambiguous Shepherd column");
    fields[name] = value ?? "";
  }
  return fields;
}

type Review = {
  decision: "exclude" | "chart";
  digest: string;
  reviewedPlainText?: string;
  /** Required per row for offset-free exports, including daylight saving changes. */
  sourceUtcOffset?: string;
};
export type NoteReviews = ReadonlyMap<string, Review>;
const timestamp = z.iso.datetime({ offset: true });
const sourceId = /^[A-Za-z0-9_.:-]{1,160}$/;

function digest(values: unknown) {
  return createHash("sha256").update(JSON.stringify(values)).digest("hex");
}

// Private operator data. Never serialize this plan into a report or log.
export function planShepherdPatientNotes(
  bundle: ShepherdBundleRows,
  reviews: NoteReviews = new Map(),
) {
  const owners = new Map<string, Map<string, string>>();
  for (const link of bundle.client_patient ?? []) {
    const { patientid, clientid, clinicid, groupid, isdeleted, deleted } =
      normalize(link);
    if (!patientid) continue;
    const ids = owners.get(patientid) ?? new Map<string, string>();
    const active = [isdeleted, deleted].every(
      (flag) => flag === undefined || /^(false|0)$/i.test(flag),
    );
    ids.set(
      JSON.stringify([clientid, clinicid, groupid, active]),
      active ? (clientid ?? "") : "",
    );
    owners.set(patientid, ids);
  }
  const rows = (bundle.patient_note ?? []).map(normalize);
  const ids = new Set<string>();
  const duplicates = new Set<string>();
  for (const { id } of rows) {
    if (!id) continue;
    if (ids.has(id)) duplicates.add(id);
    ids.add(id);
  }
  return rows.map((row) => {
    const { id, patientid, datecreated, note } = row;
    if (!id || !sourceId.test(id) || duplicates.has(id))
      return { status: "invalidIdentity" } as const;
    if (/^(true|1)$/i.test(row.isdeleted ?? ""))
      return { status: "deleted" } as const;
    const links = patientid && owners.get(patientid);
    const owner = links && links.size === 1 && [...links.values()][0];
    const linkKey = links && [...links.keys()][0];
    if (
      !patientid ||
      !sourceId.test(patientid) ||
      !owner ||
      !sourceId.test(owner) ||
      (row.clientid && row.clientid !== owner) ||
      ((row.clinicid || row.groupid) &&
        !links.has(JSON.stringify([owner, row.clinicid, row.groupid, true])))
    )
      return { status: "unresolvedOwner" } as const;
    const date = datecreated?.replace(" ", "T");
    const local =
      z.iso.datetime({ local: true }).safeParse(date).success &&
      !date?.endsWith("Z") &&
      !timestamp.safeParse(date).success;
    const author = row.createdbyuserid || row.authorid;
    if (
      !/^(false|0)$/i.test(row.isdeleted ?? "") ||
      !note?.trim() ||
      note.includes("\0") ||
      !date ||
      (!local && !timestamp.safeParse(date).success) ||
      (author && !sourceId.test(author))
    )
      return { status: "invalidSource" } as const;

    const fingerprint = digest([
      Object.entries(row).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
      linkKey,
    ]);
    const review = reviews.get(id);
    const metadata = { id, digest: fingerprint };
    if (!review || review.digest !== fingerprint)
      return { status: "needsReview", ...metadata } as const;
    if (review.decision === "exclude") return { status: "excluded" } as const;
    // Patient chart notes are plain text. Never interpret source markup or
    // silently rewrite/truncate clinical text. Rich text needs separate review.
    const instant = local ? date + (review.sourceUtcOffset ?? "") : date;
    if (
      !timestamp.safeParse(instant).success ||
      !Number.isFinite(Date.parse(instant))
    )
      return { status: "needsReview", ...metadata } as const;
    const body = review.reviewedPlainText ?? note;
    const content = `Imported Shepherd note ${id}${author ? " · Source author ID " + author : ""}\n\n${body}`;
    if (
      review.decision !== "chart" ||
      !body.trim() ||
      body.includes("\0") ||
      /<\/?[a-z!]/i.test(body) ||
      content.length > PATIENT_NOTE_MAX_LENGTH
    )
      return { status: "needsReview", ...metadata } as const;
    return {
      status: "approved",
      ...metadata,
      patientid,
      owner,
      content,
      createdAt: new Date(instant),
    } as const;
  });
}

export function shepherdNoteCoverage(
  bundle: ShepherdBundleRows,
  reviews?: NoteReviews,
) {
  const counts = {
    sourceRows: 0,
    deleted: 0,
    invalidIdentity: 0,
    unresolvedOwner: 0,
    invalidSource: 0,
    needsReview: 0,
    excluded: 0,
    approved: 0,
  };
  for (const { status } of planShepherdPatientNotes(bundle, reviews)) {
    counts.sourceRows++;
    counts[status]++;
  }
  return counts;
}
