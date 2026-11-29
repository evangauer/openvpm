import { describe, expect, it } from "vitest";
import { SCRIBE_MAX_RECORDING_SECONDS } from "../audio";
import {
  draftFromOwnRecording,
  meteredMinutesFor,
  recordingMatches,
  SCRIBE_METERED_SECONDS_PER_MINUTE,
  SCRIBE_RECORDING_MAX_AUDIO_SECONDS,
} from "../recordings";

describe("scribe recording metering", () => {
  it("meters whole Scribe minutes, rounded up per recording", () => {
    expect(SCRIBE_METERED_SECONDS_PER_MINUTE).toBe(60);
    expect(meteredMinutesFor(0)).toBe(0);
    expect(meteredMinutesFor(1)).toBe(1);
    expect(meteredMinutesFor(60)).toBe(1);
    expect(meteredMinutesFor(61)).toBe(2);
    expect(meteredMinutesFor(20 * 60)).toBe(20);
    expect(meteredMinutesFor(45 * 60 + 1)).toBe(46);
  });

  it("lets the longest recording finish, with room for its last part", () => {
    expect(SCRIBE_RECORDING_MAX_AUDIO_SECONDS).toBeGreaterThan(
      SCRIBE_MAX_RECORDING_SECONDS,
    );
    expect(SCRIBE_RECORDING_MAX_AUDIO_SECONDS).toBeLessThanOrEqual(
      SCRIBE_MAX_RECORDING_SECONDS + 10 * 60,
    );
  });

  it("only matches a recording for the same person, visit and kind of device", () => {
    const recording = {
      createdBy: "user-1",
      appointmentId: "visit-1",
      source: "browser",
      audioSeconds: 30,
      deviceKeyHash: null,
    };
    const expected = {
      userId: "user-1",
      appointmentId: "visit-1",
      source: "browser" as const,
    };
    expect(recordingMatches(recording, expected)).toBe(true);
    expect(recordingMatches(recording, { ...expected, userId: "user-2" })).toBe(false);
    expect(recordingMatches(recording, { ...expected, appointmentId: null })).toBe(false);
    expect(recordingMatches(recording, { ...expected, source: "phone" })).toBe(false);
  });

  it("includes a standalone draft only for the person's own recording with audio", () => {
    const recording = {
      createdBy: "user-1",
      appointmentId: null,
      source: "browser",
      audioSeconds: 42,
      deviceKeyHash: null,
    };
    expect(draftFromOwnRecording(recording, "user-1")).toBe(true);
    expect(draftFromOwnRecording(recording, "user-2")).toBe(false);
    expect(draftFromOwnRecording({ ...recording, audioSeconds: 0 }, "user-1")).toBe(false);
    expect(
      draftFromOwnRecording({ ...recording, appointmentId: "visit-1" }, "user-1"),
    ).toBe(false);
    expect(draftFromOwnRecording(null, "user-1")).toBe(false);
  });
});
