import type { SoapDraft } from "@/lib/ai/soap-draft";
import { formatScribeNote } from "./policy";

/** In-memory only; never persist source clinical text to browser storage. */
export function scribeInputRevision(input: {
  patientName?: string;
  species?: string;
  transcript: string;
}): string {
  return JSON.stringify([
    input.patientName?.trim() ?? "",
    input.species?.trim() ?? "",
    input.transcript.trim(),
  ]);
}

export function scribeDraftIsCopied(input: {
  draft: SoapDraft | null;
  copiedNote: string | null;
  inputRevision: string;
  draftRevision: string | null;
  copiedRevision: string | null;
}): boolean {
  return input.draft !== null && input.copiedNote !== null &&
    input.draftRevision === input.inputRevision &&
    input.copiedRevision === input.inputRevision &&
    input.copiedNote === formatScribeNote(input.draft);
}
