import { describe, expect, it } from "vitest";
import type { ReceptionistEvent } from "@openpims/receptionist";
import {
  attentionCopy,
  callDateLabel,
  callIdentity,
  callPageOffset,
  callPreview,
  currentTranscript,
  durationLabel,
  followupLabel,
  receptionistCallPath,
  transcriptText,
  validCallId,
} from "./presentation";

describe("receptionist call presentation", () => {
  it("shows only the revised interrupted utterance in conversation order", () => {
    const rows: { id: number; event: ReceptionistEvent }[] = [
      {
        id: 1,
        event: {
          type: "transcript",
          itemId: "a",
          role: "assistant",
          text: "I can help with a message or an appointment request.",
        },
      },
      {
        id: 2,
        event: {
          type: "transcript",
          itemId: "b",
          role: "caller",
          text: "A message, please.",
        },
      },
      {
        id: 3,
        event: {
          type: "transcript",
          itemId: "a",
          role: "assistant",
          text: "I can help with a message",
        },
      },
    ];
    expect(currentTranscript(rows).map((row) => row.id)).toEqual([3, 2]);
  });
  it("does not display speech that the caller never heard", () => {
    const rows: { event: ReceptionistEvent }[] = [
      {
        event: {
          type: "transcript",
          itemId: "a",
          role: "assistant",
          text: "Not played",
        },
      },
      {
        event: { type: "transcript", itemId: "a", role: "assistant", text: "" },
      },
      { event: { type: "usage", inputAudioTokens: 12 } },
    ];
    expect(currentTranscript(rows)).toEqual([]);
  });
  it("keeps missing duration distinct from a zero-second call", () => {
    expect(durationLabel(null)).toBe("Not yet measured");
    expect(durationLabel(0)).toBe("0m 0s");
    expect(durationLabel(125)).toBe("2m 5s");
  });
  it("uses saved callback details rather than inferring them from the transcript", () => {
    const rows: { event: ReceptionistEvent }[] = [
      {
        event: {
          type: "transcript",
          itemId: "a",
          role: "caller",
          text: "I'm Alex and my number is 1234.",
        },
      },
      {
        event: {
          type: "appointment_request",
          callerName: "Taylor",
          callbackNumber: "+12025550121",
          petName: "Milo",
          body: "Please call about a wellness visit.",
        },
      },
    ];
    expect(callIdentity(rows, "+12025550122")).toEqual({
      name: "Taylor",
      callbackNumber: "+12025550121",
      petName: "Milo",
    });
    expect(callIdentity(rows.slice(0, 1), "+12025550122")).toEqual({
      name: "+12025550122",
      callbackNumber: "+12025550122",
      petName: null,
    });
    expect(callIdentity([], null)).toEqual({
      name: "Unknown caller",
      callbackNumber: null,
      petName: null,
    });
  });
  it("copies the revised conversation without unheard speech or usage metadata", () => {
    const rows: { event: ReceptionistEvent }[] = [
      {
        event: {
          type: "transcript",
          itemId: "a",
          role: "assistant",
          text: "Before interruption",
        },
      },
      {
        event: {
          type: "transcript",
          itemId: "b",
          role: "caller",
          text: "A message, please.",
        },
      },
      {
        event: {
          type: "transcript",
          itemId: "a",
          role: "assistant",
          text: "Hello.",
        },
      },
      {
        event: {
          type: "transcript",
          itemId: "c",
          role: "assistant",
          text: "Never heard",
        },
      },
      {
        event: { type: "transcript", itemId: "c", role: "assistant", text: "" },
      },
      { event: { type: "usage", inputAudioTokens: 12 } },
    ];
    expect(transcriptText(rows)).toBe(
      "AI receptionist: Hello.\n\nCaller: A message, please.",
    );
  });
  it("does not describe an uncertain staff transfer as a failed or successful handoff", () => {
    const call = {
      status: "ended",
      terminalReason: "recovered",
      needsAttention: true,
    };
    const copy = attentionCopy(call, [
      { event: { type: "transfer", state: "unknown" } },
    ]);
    expect(copy?.title).toBe("Check the staff transfer");
    expect(copy?.description).toContain("may already be speaking with staff");
    expect(
      attentionCopy(call, [{ event: { type: "transfer", state: "requested" } }])
        ?.title,
    ).toBe("Check the staff transfer");
    expect(
      attentionCopy(
        { ...call, terminalReason: "transferred", needsAttention: false },
        [{ event: { type: "transfer", state: "connected" } }],
      ),
    ).toBeNull();
  });
  it("explains recovery separately from staff follow-up", () => {
    const copy = attentionCopy({
      status: "recovering",
      terminalReason: null,
      needsAttention: true,
    });
    expect(copy?.description).toContain(
      "does not end a call or release its usage reservation",
    );
    expect(
      attentionCopy(
        { status: "ended", terminalReason: "completed", needsAttention: true },
        [{ event: { type: "transfer", state: "failed" } }],
      )?.title,
    ).toBe("The staff transfer did not connect");
  });
  it("uses honest empty previews and labels", () => {
    const call = {
      preview: null,
      status: "ended",
      requestCount: 1,
      messageCount: 0,
    };
    expect(callPreview(call)).toContain("Staff confirmation is needed");
    expect(callPreview({ ...call, preview: "  Callback tomorrow  " })).toBe(
      "Callback tomorrow",
    );
    expect(callPreview({ ...call, requestCount: 0 })).toContain(
      "No structured message saved",
    );
    expect(followupLabel("in_progress")).toBe("In progress");
    expect(followupLabel("done")).toBe("Done");
    expect(callDateLabel("invalid")).toBe("Date unavailable");
  });
  it("replaces an unconfirmed transfer warning only after a manually verified call ends", () => {
    const events: { event: ReceptionistEvent }[] = [
      { event: { type: "transfer", state: "unknown" } },
      {
        event: {
          type: "reconciliation",
          outcome: "transferred",
          evidenceReference: "carrier-case-123",
        },
      },
    ];
    expect(
      attentionCopy(
        {
          status: "ended",
          terminalReason: "transferred",
          needsAttention: true,
        },
        events,
      ),
    ).toBeNull();
    expect(
      attentionCopy(
        { status: "recovering", terminalReason: null, needsAttention: true },
        events,
      )?.title,
    ).toBe("Check the staff transfer");
  });
  it("keeps caller follow-up guidance after an operator confirms termination", () => {
    const events: { event: ReceptionistEvent }[] = [
      { event: { type: "transfer", state: "unknown" } },
      {
        event: {
          type: "reconciliation",
          outcome: "terminated",
          evidenceReference: "carrier-case-124",
        },
      },
    ];
    expect(
      attentionCopy(
        { status: "ended", terminalReason: "recovered", needsAttention: true },
        events,
      )?.title,
    ).toBe("This call was recovered after an interruption");
  });
  it("rejects malformed detail IDs and keeps deep links within the calls workspace", () => {
    const id = "7a44769c-8bfa-4b23-b326-9d504e19fa9a";
    expect(validCallId(id)).toBe(true);
    expect(validCallId("https://example.com")).toBe(false);
    expect(validCallId(null)).toBe(false);
    expect(receptionistCallPath(id)).toBe(`/receptionist?tab=calls&call=${id}`);
    expect(receptionistCallPath(null)).toBe("/receptionist?tab=calls");
  });
  it("returns to an existing page after another staff member clears the last open call", () => {
    expect(callPageOffset(40, 40, 20)).toBe(20);
    expect(callPageOffset(20, 0, 20)).toBe(0);
    expect(callPageOffset(20, 21, 20)).toBe(20);
    expect(callPageOffset(0, 60, 20)).toBe(0);
  });
});
