import { describe, expect, it } from "vitest";
import { formatScribeNote } from "../policy";
import { scribeDraftIsCopied, scribeInputRevision } from "../revision";

const source = { patientName: "Milo", species: "cat", transcript: "No vomiting. Weight corrected from 4.7 to 4.8 kg. Call tomorrow." };
const draft = { subjective: "No vomiting.", objective: "4.8 kg", assessment: "[add assessment]", plan: "Call tomorrow." };
const revision = scribeInputRevision(source);
const copied = { draft, copiedNote: formatScribeNote(draft), inputRevision: revision, draftRevision: revision, copiedRevision: revision };

describe("standalone Scribe source revision", () => {
  it("acknowledges only the copied note and its exact source context", () => {
    expect(scribeDraftIsCopied(copied)).toBe(true);
    expect(scribeDraftIsCopied({ ...copied, copiedRevision: null })).toBe(false);
  });
  it.each([
    { ...source, transcript: `${source.transcript} Late addendum: review follow-up.` },
    { ...source, patientName: "Nova" },
    { ...source, species: "dog" },
  ])("protects uncopied source or identity changes", (input) => {
    expect(scribeDraftIsCopied({ ...copied, inputRevision: scribeInputRevision(input) })).toBe(false);
  });
  it("does not bless a stale provider response or subsequent clinician edit", () => {
    expect(scribeDraftIsCopied({ ...copied, draftRevision: "previous request" })).toBe(false);
    expect(scribeDraftIsCopied({ ...copied, draft: { ...draft, plan: "Review before sharing." } })).toBe(false);
  });
});
