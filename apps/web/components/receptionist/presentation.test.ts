import { describe, expect, it } from "vitest";
import type { ReceptionistEvent } from "@openpims/receptionist";
import { currentTranscript, durationLabel } from "./presentation";

describe("receptionist call presentation", () => {
  it("shows only the revised interrupted utterance in conversation order", () => {
    const rows: { id: number; event: ReceptionistEvent }[] = [
      { id: 1, event: { type: "transcript", itemId: "a", role: "assistant", text: "I can help with a message or an appointment request." } },
      { id: 2, event: { type: "transcript", itemId: "b", role: "caller", text: "A message, please." } },
      { id: 3, event: { type: "transcript", itemId: "a", role: "assistant", text: "I can help with a message" } },
    ];
    expect(currentTranscript(rows).map((row) => row.id)).toEqual([3, 2]);
  });
  it("does not display speech that the caller never heard", () => {
    const rows: { event: ReceptionistEvent }[] = [
      { event: { type: "transcript", itemId: "a", role: "assistant", text: "Not played" } },
      { event: { type: "transcript", itemId: "a", role: "assistant", text: "" } },
      { event: { type: "usage", inputAudioTokens: 12 } },
    ];
    expect(currentTranscript(rows)).toEqual([]);
  });
  it("keeps missing duration distinct from a zero-second call", () => {
    expect(durationLabel(null)).toBe("Not yet measured");
    expect(durationLabel(0)).toBe("0m 0s");
    expect(durationLabel(125)).toBe("2m 5s");
  });
});
