import { APICallError, RetryError } from "ai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import {
  bytesToBase64,
  encodeWav,
  SCRIBE_SAMPLE_RATE,
} from "@/lib/scribe/audio";
import { SCRIBE_ENABLED_ENV } from "@/lib/scribe/availability";

const mocks = vi.hoisted(() => ({
  reservePreviewAi: vi.fn(),
  recordAuditLog: vi.fn(async () => undefined),
  draftScribeNote: vi.fn(),
  transcribeScribeSegment: vi.fn(),
  isScribeAudioConfigured: vi.fn(() => true),
  rateLimit: vi.fn(
    async (): Promise<{ success: boolean; resetAt?: Date }> => ({ success: true }),
  ),
  refundRateLimit: vi.fn(async () => undefined),
  recordUsage: vi.fn(async () => undefined),
  readHostedAiAccess: vi.fn(async () => ({
    allowed: true,
    reason: "allowed",
    message: null as string | null,
  })),
  lockPractice: vi.fn(async () => true),
  findRecording: vi.fn(async (): Promise<unknown> => null),
  readUsageAvailability: vi.fn(
    async (
      _db: unknown,
      _practiceId: string,
      unit: string,
    ): Promise<{
      allowed: boolean;
      unit: string;
      used: number | null;
      cap: number | null;
      message: string | null;
    }> => ({ allowed: true, unit, used: null, cap: null, message: null }),
  ),
  addRecordingAudio: vi.fn(async () => ({
    recordingId: "recording-row-1",
    audioSeconds: 1,
    minutesDue: 1,
    first: true,
  })),
  purgePracticeScribeData: vi.fn(async () => undefined),
  loadScribeVocabulary: vi.fn(async () => ["Otomax"]),
}));

vi.mock("@/lib/scribe/vocabulary", () => ({
  loadScribeVocabulary: mocks.loadScribeVocabulary,
}));

vi.mock("@/lib/audit", () => ({ recordAuditLog: mocks.recordAuditLog }));
vi.mock("@/lib/scribe/draft", () => ({
  draftScribeNote: mocks.draftScribeNote,
}));
vi.mock("@/lib/scribe/transcribe", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/scribe/transcribe")>()),
  transcribeScribeSegment: mocks.transcribeScribeSegment,
  isScribeAudioConfigured: mocks.isScribeAudioConfigured,
}));
vi.mock("@/lib/rate-limit", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/rate-limit")>()),
  rateLimit: mocks.rateLimit,
  refundRateLimit: mocks.refundRateLimit,
}));
vi.mock("@/lib/billing/usage", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/billing/usage")>()),
  recordUsageEvent: mocks.recordUsage,
}));
vi.mock("@/lib/billing/usage-limits", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/billing/usage-limits")>()),
  readUsageAvailability: mocks.readUsageAvailability,
}));
vi.mock("@/lib/billing/preview-reservations", () => ({ reservePreviewAi: mocks.reservePreviewAi }));

vi.mock("@/lib/billing/ai-access", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/billing/ai-access")>()),
  readHostedAiAccess: mocks.readHostedAiAccess,
}));
vi.mock("@/lib/recovery-hold", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/recovery-hold")>()),
  lockPracticeForExternalSideEffects: mocks.lockPractice,
}));

vi.mock("@/lib/scribe/recordings", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/scribe/recordings")>()),
  findRecording: mocks.findRecording,
  addRecordingAudio: mocks.addRecordingAudio,
}));
vi.mock("@/lib/scribe/visit-store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/scribe/visit-store")>()),
  purgePracticeScribeData: mocks.purgePracticeScribeData,
}));

const { scribeRouter } = await import("../routers/scribe");
const { SoapDraftUnavailableError } = await import("@/lib/ai/soap-draft");

const PRACTICE_ID = "00000000-0000-0000-0000-0000000000aa";
const USER_ID = "00000000-0000-0000-0000-000000000001";
const TRANSCRIPT = "Owner says Biscuit has been limping for two days.";
const DRAFT = {
  subjective: "Limping for two days.",
  objective: "",
  assessment: "",
  plan: "",
};
const AUDIO = bytesToBase64(
  encodeWav(new Int16Array(SCRIBE_SAMPLE_RATE).fill(900)),
);
const RECORDING_KEY = "11111111-1111-4111-8111-111111111111";
const OPTED_IN = [{ settings: { scribe: { enabled: true } } }];
const NOT_OPTED_IN = [{ settings: {} }];

function createDb(selectResults: unknown[][] = [], updatedRows: unknown[] = []) {
  const results = [...selectResults];
  const select = vi.fn(() => {
    const result = results.shift() ?? [];
    const builder = {
      from: vi.fn(() => builder),
      where: vi.fn(() => builder),
      limit: vi.fn(async () => result),
    };
    return builder;
  });
  const insertValues = vi.fn(async (_values: unknown) => undefined);
  const insert = vi.fn(() => ({ values: insertValues }));
  const updateSet = vi.fn(() => ({
    where: vi.fn(() => ({ returning: vi.fn(async () => updatedRows) })),
  }));
  const update = vi.fn(() => ({ set: updateSet }));
  const db: Record<string, unknown> = {
    transaction: async (fn: (tx: unknown) => unknown) => fn(db),
    execute: vi.fn(async () => undefined),
    select,
    insert,
    update,
  };
  return { db, select, insertValues, update, updateSet };
}

function caller(db: Record<string, unknown>, role = "veterinarian") {
  const session = {
    user: {
      id: USER_ID,
      email: "doctor@example.com",
      name: "Doctor",
      role,
      practiceId: PRACTICE_ID,
    },
  };
  return scribeRouter.createCaller({ db, session } as never);
}

beforeEach(() => {
  vi.stubEnv(SCRIBE_ENABLED_ENV, "true");
  mocks.draftScribeNote.mockResolvedValue(DRAFT);
  mocks.transcribeScribeSegment.mockResolvedValue("He has been limping.");
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.clearAllMocks();
});

describe("scribe availability", () => {
  it("reports unavailable without reading the clinic while the deployment is dark", async () => {
    vi.stubEnv(SCRIBE_ENABLED_ENV, "false");
    const { db, select } = createDb([OPTED_IN]);
    await expect(caller(db, "admin").availability()).resolves.toEqual({
      available: false,
      enabled: false,
      canManage: false,
      configured: false,
      canRecord: false,
      aiBlocked: null,
    });
    expect(select).not.toHaveBeenCalled();
  });

  it.each(["technician", "front_desk", "viewer"])(
    "reports unavailable to the %s role",
    async (role) => {
      const { db, select } = createDb([OPTED_IN]);
      await expect(caller(db, role).availability()).resolves.toMatchObject({
        available: false,
        enabled: false,
      });
      expect(select).not.toHaveBeenCalled();
    },
  );

  it("says up front when the clinic's plan holds AI back", async () => {
    // Before anyone records a visit, not when its first part is refused.
    mocks.readHostedAiAccess.mockResolvedValueOnce({
      allowed: false,
      reason: "billing_setup_required",
      message: "Add a card to your trial to try OpenVPM AI.",
    });
    await expect(
      caller(createDb([OPTED_IN]).db, "admin").availability(),
    ).resolves.toMatchObject({
      enabled: true,
      aiBlocked: {
        needsCard: true,
        message: "Add a card to your trial to try OpenVPM AI.",
      },
    });
    await expect(
      caller(createDb([OPTED_IN]).db).availability(),
    ).resolves.toMatchObject({ aiBlocked: null });
  });

  it("separates the clinic opt-in from who may change it", async () => {
    await expect(
      caller(createDb([NOT_OPTED_IN]).db, "admin").availability(),
    ).resolves.toMatchObject({ available: true, enabled: false, canManage: true });
    await expect(
      caller(createDb([OPTED_IN]).db).availability(),
    ).resolves.toMatchObject({ available: true, enabled: true, canManage: false });
  });
});

describe("scribe clinic opt-in", () => {
  it("lets only an administrator change it", async () => {
    const { db, update } = createDb([], OPTED_IN);
    await expect(
      caller(db).setEnabled({ enabled: true }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(update).not.toHaveBeenCalled();

    await expect(
      caller(db, "admin").setEnabled({ enabled: true }),
    ).resolves.toEqual({ enabled: true });
    expect(update).toHaveBeenCalledTimes(1);
  });

  it("deletes what Scribe was holding when a clinic turns it off", async () => {
    const off = createDb([], NOT_OPTED_IN);
    await expect(
      caller(off.db, "admin").setEnabled({ enabled: false }),
    ).resolves.toEqual({ enabled: false });
    expect(mocks.purgePracticeScribeData).toHaveBeenCalledWith(off.db, PRACTICE_ID);

    mocks.purgePracticeScribeData.mockClear();
    const on = createDb([], OPTED_IN);
    await caller(on.db, "admin").setEnabled({ enabled: true });
    expect(mocks.purgePracticeScribeData).not.toHaveBeenCalled();
  });

  it("cannot be changed while the deployment is dark", async () => {
    vi.stubEnv(SCRIBE_ENABLED_ENV, "false");
    const { db, update } = createDb([], OPTED_IN);
    await expect(
      caller(db, "admin").setEnabled({ enabled: true }),
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
    expect(update).not.toHaveBeenCalled();
  });
});

describe("hosted rollout list", () => {
  beforeEach(() => {
    vi.stubEnv("HOSTED_BILLING_ENABLED", "true");
  });

  it("hides Scribe from a hosted clinic that is not on the list", async () => {
    vi.stubEnv("SCRIBE_PRACTICE_IDS", "00000000-0000-0000-0000-0000000000bb");
    const { db, select, update } = createDb([OPTED_IN], OPTED_IN);
    await expect(caller(db, "admin").availability()).resolves.toMatchObject({
      available: false,
    });
    expect(select).not.toHaveBeenCalled();
    await expect(
      caller(db, "admin").setEnabled({ enabled: true }),
    ).rejects.toBeInstanceOf(Error);
    expect(update).not.toHaveBeenCalled();
  });

  it("treats an empty list as no clinic", async () => {
    vi.stubEnv("SCRIBE_PRACTICE_IDS", "");
    await expect(
      caller(createDb([OPTED_IN]).db, "admin").availability(),
    ).resolves.toMatchObject({ available: false });
  });

  it("opens Scribe to a listed clinic, or to every clinic with *", async () => {
    for (const list of [`other, ${PRACTICE_ID}`, "*"]) {
      vi.stubEnv("SCRIBE_PRACTICE_IDS", list);
      await expect(
        caller(createDb([OPTED_IN]).db, "admin").availability(),
      ).resolves.toMatchObject({ available: true, enabled: true });
    }
  });

  it("is ignored on self-hosted installations", async () => {
    vi.stubEnv("HOSTED_BILLING_ENABLED", "false");
    vi.stubEnv("SCRIBE_PRACTICE_IDS", "");
    await expect(
      caller(createDb([OPTED_IN]).db, "admin").availability(),
    ).resolves.toMatchObject({ available: true });
  });
});

describe("scribe drafting", () => {
  it("drafts for an opted-in clinic, meters the run and records sizes only", async () => {
    const { db, insertValues } = createDb([OPTED_IN]);
    await expect(
      caller(db).draftFromTranscript({
        transcript: TRANSCRIPT,
        patientName: "Biscuit",
      }),
    ).resolves.toEqual(DRAFT);

    expect(mocks.draftScribeNote).toHaveBeenCalledWith(
      {
        transcript: TRANSCRIPT,
        patientName: "Biscuit",
        // The clinic's product names, for spelling drug names in the note.
        vocabulary: ["Otomax"],
      },
      { onUsage: expect.any(Function) },
    );
    // A pasted or typed transcript is not from a Scribe recording, so the
    // draft is one AI action.
    expect(mocks.recordUsage).toHaveBeenCalledWith(
      db,
      expect.objectContaining({
        practiceId: PRACTICE_ID,
        feature: "soap_draft",
        quantity: 1,
        billableQuantity: 1,
      }),
      expect.anything(),
    );
    expect(insertValues).toHaveBeenCalledTimes(1);
    const entry = insertValues.mock.calls[0]?.[0];
    expect(entry).toEqual({
      practiceId: PRACTICE_ID,
      userId: USER_ID,
      action: "drafted",
      entityType: "scribe_note",
      entityId: null,
      changes: { transcriptCharacters: TRANSCRIPT.length },
    });
    expect(JSON.stringify(entry)).not.toContain("Biscuit");
    expect(mocks.recordAuditLog).not.toHaveBeenCalled();
  });

  it("keeps the transcript out of the generic mutation audit", () => {
    const trpc = readFileSync(new URL("../trpc.ts", import.meta.url), "utf8");
    const skipList = trpc.slice(
      trpc.indexOf("Audit other successful mutations"),
      trpc.indexOf("const rawInput = await getRawInput()"),
    );
    for (const path of [
      "scribe.draftFromTranscript",
      "scribe.transcribeSegment",
      "scribe.transcribeVisitSegment",
      "scribe.draftVisitNote",
    ]) {
      expect(skipList).toContain(`"${path}"`);
    }
  });

  it("still returns the draft when the audit entry cannot be written", async () => {
    const { db, insertValues } = createDb([OPTED_IN]);
    insertValues.mockRejectedValueOnce(new Error("audit unavailable"));
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    await expect(
      caller(db).draftFromTranscript({ transcript: TRANSCRIPT }),
    ).resolves.toEqual(DRAFT);
    expect(JSON.stringify(error.mock.calls)).not.toContain("Biscuit");
    error.mockRestore();
  });

  it("refuses while the deployment is dark, before reading or calling the provider", async () => {
    vi.stubEnv(SCRIBE_ENABLED_ENV, "false");
    const { db, select } = createDb([OPTED_IN]);
    await expect(
      caller(db).draftFromTranscript({ transcript: TRANSCRIPT }),
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
    expect(select).not.toHaveBeenCalled();
    expect(mocks.draftScribeNote).not.toHaveBeenCalled();
  });

  it("refuses a clinic that has not opted in", async () => {
    const { db } = createDb([NOT_OPTED_IN]);
    await expect(
      caller(db, "admin").draftFromTranscript({ transcript: TRANSCRIPT }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(mocks.rateLimit).not.toHaveBeenCalled();
    expect(mocks.draftScribeNote).not.toHaveBeenCalled();
  });

  it.each(["technician", "front_desk", "viewer"])(
    "refuses the %s role",
    async (role) => {
      const { db } = createDb([OPTED_IN]);
      await expect(
        caller(db, role).draftFromTranscript({ transcript: TRANSCRIPT }),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });
      expect(mocks.draftScribeNote).not.toHaveBeenCalled();
    },
  );

  it("rejects an empty or oversized transcript and unknown fields", async () => {
    const { db } = createDb([OPTED_IN, OPTED_IN, OPTED_IN]);
    for (const input of [
      { transcript: "   " },
      { transcript: "x".repeat(60_001) },
      { transcript: TRANSCRIPT, patientId: USER_ID },
    ]) {
      await expect(
        caller(db).draftFromTranscript(input as never),
      ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    }
    expect(mocks.draftScribeNote).not.toHaveBeenCalled();
  });

  it("stops at the rate limit, a recovery hold, or missing AI access", async () => {
    mocks.rateLimit.mockResolvedValueOnce({ success: false });
    await expect(
      caller(createDb([OPTED_IN]).db).draftFromTranscript({
        transcript: TRANSCRIPT,
      }),
    ).rejects.toMatchObject({ code: "TOO_MANY_REQUESTS" });

    mocks.lockPractice.mockResolvedValueOnce(false);
    await expect(
      caller(createDb([OPTED_IN]).db).draftFromTranscript({
        transcript: TRANSCRIPT,
      }),
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });

    mocks.readHostedAiAccess.mockResolvedValueOnce({
      allowed: false,
      reason: "subscription_inactive",
      message: "Subscription inactive.",
    });
    await expect(
      caller(createDb([OPTED_IN]).db).draftFromTranscript({
        transcript: TRANSCRIPT,
      }),
    ).rejects.toMatchObject({
      code: "FORBIDDEN",
      message: "Subscription inactive.",
    });

    expect(mocks.draftScribeNote).not.toHaveBeenCalled();
    expect(mocks.recordUsage).not.toHaveBeenCalled();
  });

  it("does not meter or audit a draft the provider failed to produce", async () => {
    mocks.draftScribeNote.mockRejectedValueOnce(new Error("provider down"));
    const { db, insertValues } = createDb([OPTED_IN]);
    await expect(
      caller(db).draftFromTranscript({ transcript: TRANSCRIPT }),
    ).rejects.toMatchObject({
      code: "INTERNAL_SERVER_ERROR",
      message: "Could not draft the note. Try again.",
    });
    expect(mocks.recordUsage).not.toHaveBeenCalled();
    expect(insertValues).not.toHaveBeenCalled();
  });
});

describe("drafts included with a recording", () => {
  const ownRecording = {
    createdBy: USER_ID,
    appointmentId: null,
    source: "browser",
    audioSeconds: 1,
    deviceKeyHash: null,
  };

  it("ends after a day's worth, before the provider is called", async () => {
    mocks.findRecording.mockResolvedValueOnce(ownRecording);
    mocks.rateLimit
      .mockResolvedValueOnce({ success: true })
      .mockResolvedValueOnce({ success: false });

    await expect(
      caller(createDb([OPTED_IN]).db).draftFromTranscript({
        transcript: TRANSCRIPT,
        recordingKey: RECORDING_KEY,
      }),
    ).rejects.toMatchObject({
      code: "TOO_MANY_REQUESTS",
      message: expect.stringContaining("drafted many times today"),
    });

    expect(mocks.rateLimit).toHaveBeenLastCalledWith({
      key: `scribe-included-draft:${PRACTICE_ID}:${RECORDING_KEY}`,
      limit: 20,
      windowMs: 24 * 60 * 60 * 1000,
    });
    expect(mocks.draftScribeNote).not.toHaveBeenCalled();
  });

  const refused = (statusCode?: number) =>
    new APICallError({
      message: "No answer",
      url: "https://ai.example.com",
      requestBodyValues: {},
      statusCode,
    });

  it.each([
    ["the provider is overloaded", refused(529), true],
    [
      "it stays overloaded",
      new RetryError({
        message: "Gave up",
        reason: "maxRetriesExceeded",
        errors: [refused(529), refused(529)],
      }),
      true,
    ],
    ["it can't be reached", refused(), true],
    [
      "Google refuses our sign-in",
      Object.assign(new Error("Error code invalid_target"), {
        response: { status: 400 },
        code: 400,
      }),
      true,
    ],
    [
      "Google's sign-in can't be reached",
      Object.assign(new Error("request failed"), { code: "ENOTFOUND" }),
      true,
    ],
    ["our time limit ends its work", new DOMException("Too slow", "TimeoutError"), false],
    ["its answer can't be read", refused(200), false],
    ["its answer has no note", new SoapDraftUnavailableError(), false],
  ])("when %s, the draft is given back: %#", async (_when, error, givenBack) => {
    const resetAt = new Date("2026-05-02T09:00:00Z");
    mocks.findRecording.mockResolvedValueOnce(ownRecording);
    mocks.rateLimit
      .mockResolvedValueOnce({ success: true })
      .mockResolvedValueOnce({ success: true, resetAt });
    mocks.draftScribeNote.mockRejectedValueOnce(error);

    await expect(
      caller(createDb([OPTED_IN]).db).draftFromTranscript({
        transcript: TRANSCRIPT,
        recordingKey: RECORDING_KEY,
      }),
    ).rejects.toThrow();

    expect(mocks.refundRateLimit.mock.calls).toEqual(
      givenBack
        ? [[`scribe-included-draft:${PRACTICE_ID}:${RECORDING_KEY}`, resetAt]]
        : [],
    );
  });

  it("does not limit pasted transcripts, which are counted one by one", async () => {
    await caller(createDb([OPTED_IN]).db).draftFromTranscript({
      transcript: TRANSCRIPT,
    });
    expect(mocks.rateLimit).toHaveBeenCalledTimes(1);
    expect(mocks.recordUsage).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ billableQuantity: 1 }),
      expect.anything(),
    );
  });
});

describe("scribe recording", () => {
  it("transcribes a segment and hands the decoded audio to the provider", async () => {
    const { db } = createDb([OPTED_IN]);
    await expect(
      caller(db).transcribeSegment({
        audio: AUDIO,
        recordingKey: RECORDING_KEY,
        previousTail: "and he is off his food",
        species: "Dog",
      }),
    ).resolves.toEqual({ text: "He has been limping." });

    const input = mocks.transcribeScribeSegment.mock.calls[0]![0];
    expect(input.wav).toBeInstanceOf(Uint8Array);
    expect(input.wav.length).toBe(44 + SCRIBE_SAMPLE_RATE * 2);
    expect(input).toMatchObject({
      vocabulary: ["Otomax"],
      previousTail: "and he is off his food",
      species: "Dog",
    });
    expect(mocks.recordAuditLog).not.toHaveBeenCalled();
  });

  it("meters by the audio the server measured, not by what the page says", async () => {
    const first = createDb([OPTED_IN]);
    await caller(first.db).transcribeSegment({
      audio: AUDIO,
      recordingKey: RECORDING_KEY,
    });
    // AUDIO is exactly one second long.
    expect(mocks.addRecordingAudio).toHaveBeenCalledWith(
      first.db,
      expect.objectContaining({
        practiceId: PRACTICE_ID,
        userId: USER_ID,
        appointmentId: null,
        recordingKey: RECORDING_KEY,
        source: "browser",
        seconds: 1,
      }),
    );
    // Written in the same transaction as the recording counter.
    expect(mocks.recordUsage).toHaveBeenCalledWith(
      first.db,
      {
        practiceId: PRACTICE_ID,
        feature: "scribe_audio",
        sourceKey: "recording:recording-row-1:1",
        quantity: 1,
        model: null,
      },
      expect.anything(),
    );
    expect(first.insertValues).toHaveBeenCalledWith({
      practiceId: PRACTICE_ID,
      userId: USER_ID,
      action: "recorded",
      entityType: "scribe_note",
      entityId: null,
      changes: { fromPhone: 0 },
    });

    // Later audio inside the same minute is recorded (for cost) with no
    // billable minutes.
    mocks.addRecordingAudio.mockResolvedValueOnce({
      recordingId: "recording-row-1",
      audioSeconds: 2,
      minutesDue: 0,
      first: false,
    });
    const later = createDb([OPTED_IN]);
    await caller(later.db).transcribeSegment({
      audio: AUDIO,
      recordingKey: RECORDING_KEY,
    });
    expect(mocks.recordUsage).toHaveBeenCalledTimes(2);
    expect(mocks.recordUsage).toHaveBeenLastCalledWith(
      later.db,
      expect.objectContaining({
        sourceKey: "recording:recording-row-1:2",
        quantity: 0,
      }),
      expect.anything(),
    );
    expect(later.insertValues).not.toHaveBeenCalled();
  });

  it("includes a draft written from the person's own Scribe recording", async () => {
    mocks.findRecording.mockResolvedValue({
      createdBy: USER_ID,
      appointmentId: null,
      source: "browser",
      audioSeconds: 90,
      deviceKeyHash: null,
    });
    const { db } = createDb([OPTED_IN]);
    await caller(db).draftFromTranscript({
      transcript: TRANSCRIPT,
      recordingKey: RECORDING_KEY,
    });
    expect(mocks.recordUsage).toHaveBeenCalledWith(
      db,
      expect.objectContaining({ feature: "soap_draft", billableQuantity: 0 }),
      expect.anything(),
    );

    // Someone else's recording does not make a pasted transcript free.
    mocks.findRecording.mockResolvedValue({
      createdBy: "someone-else",
      appointmentId: null,
      source: "browser",
      audioSeconds: 90,
      deviceKeyHash: null,
    });
    const other = createDb([OPTED_IN]);
    await caller(other.db).draftFromTranscript({
      transcript: TRANSCRIPT,
      recordingKey: RECORDING_KEY,
    });
    expect(mocks.recordUsage).toHaveBeenLastCalledWith(
      other.db,
      expect.objectContaining({ feature: "soap_draft", billableQuantity: 1 }),
      expect.anything(),
    );
    mocks.findRecording.mockResolvedValue(null);
  });

  it("stops recording when a trial's Scribe minutes are used up", async () => {
    mocks.readUsageAvailability.mockImplementationOnce(async (_db, _practiceId, unit) => ({
      allowed: false,
      unit,
      used: 300,
      cap: 300,
      message:
        "Your free trial includes 300 Scribe minutes, and all of them have been used.",
    }));
    const { db } = createDb([OPTED_IN]);
    await expect(
      caller(db).transcribeSegment({ audio: AUDIO, recordingKey: RECORDING_KEY }),
    ).rejects.toMatchObject({
      code: "FORBIDDEN",
      message: "Your free trial includes 300 Scribe minutes, and all of them have been used.",
    });
    expect(mocks.readUsageAvailability).toHaveBeenCalledWith(
      db,
      PRACTICE_ID,
      "scribe_minute",
    );
    expect(mocks.transcribeScribeSegment).not.toHaveBeenCalled();
    expect(mocks.recordUsage).not.toHaveBeenCalled();
  });

  it("checks the AI action cap only for drafts not written from a recording", async () => {
    const pasted = createDb([OPTED_IN]);
    await caller(pasted.db).draftFromTranscript({ transcript: TRANSCRIPT });
    expect(mocks.readUsageAvailability).toHaveBeenCalledWith(
      pasted.db,
      PRACTICE_ID,
      "ai_action",
    );

    mocks.readUsageAvailability.mockClear();
    mocks.findRecording.mockResolvedValue({
      createdBy: USER_ID,
      appointmentId: null,
      source: "browser",
      audioSeconds: 90,
      deviceKeyHash: null,
    });
    const recorded = createDb([OPTED_IN]);
    await caller(recorded.db).draftFromTranscript({
      transcript: TRANSCRIPT,
      recordingKey: RECORDING_KEY,
    });
    expect(mocks.readUsageAvailability).not.toHaveBeenCalled();
    mocks.findRecording.mockResolvedValue(null);
  });

  it("has no input a page could use to skip metering", async () => {
    const { db } = createDb([OPTED_IN]);
    await expect(
      caller(db).transcribeSegment({
        audio: AUDIO,
        recordingKey: RECORDING_KEY,
        index: 1,
      } as never),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(mocks.transcribeScribeSegment).not.toHaveBeenCalled();
  });

  it("refuses a recording key that names someone else's recording", async () => {
    mocks.findRecording.mockResolvedValueOnce({
      createdBy: "00000000-0000-0000-0000-000000000099",
      appointmentId: null,
      source: "browser",
      audioSeconds: 30,
      deviceKeyHash: null,
    });
    const { db } = createDb([OPTED_IN]);
    await expect(
      caller(db).transcribeSegment({ audio: AUDIO, recordingKey: RECORDING_KEY }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(mocks.transcribeScribeSegment).not.toHaveBeenCalled();
  });

  it("stops a recording that has reached the longest length", async () => {
    mocks.findRecording.mockResolvedValueOnce({
      createdBy: USER_ID,
      appointmentId: null,
      source: "browser",
      audioSeconds: 50 * 60,
      deviceKeyHash: null,
    });
    const { db } = createDb([OPTED_IN]);
    await expect(
      caller(db).transcribeSegment({ audio: AUDIO, recordingKey: RECORDING_KEY }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(mocks.transcribeScribeSegment).not.toHaveBeenCalled();
    expect(mocks.recordUsage).not.toHaveBeenCalled();
  });

  it("refuses audio that is not a Scribe recording before reading anything", async () => {
    const { db, select } = createDb([OPTED_IN, OPTED_IN, OPTED_IN]);
    const wrongRate = bytesToBase64(encodeWav(new Int16Array(100), 44_100));
    for (const audio of ["not base64!", "aGVsbG8gd29ybGQ=", wrongRate]) {
      await expect(
        caller(db).transcribeSegment({ audio, recordingKey: RECORDING_KEY }),
      ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    }
    expect(select).not.toHaveBeenCalled();
    expect(mocks.transcribeScribeSegment).not.toHaveBeenCalled();
  });

  it("applies the same gates as drafting", async () => {
    vi.stubEnv(SCRIBE_ENABLED_ENV, "false");
    await expect(
      caller(createDb([OPTED_IN]).db).transcribeSegment({ audio: AUDIO, recordingKey: RECORDING_KEY }),
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
    vi.stubEnv(SCRIBE_ENABLED_ENV, "true");

    await expect(
      caller(createDb([NOT_OPTED_IN]).db).transcribeSegment({
        audio: AUDIO,
        recordingKey: RECORDING_KEY,
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });

    for (const role of ["technician", "front_desk", "viewer"]) {
      await expect(
        caller(createDb([OPTED_IN]).db, role).transcribeSegment({
          audio: AUDIO,
          recordingKey: RECORDING_KEY,
        }),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });
    }

    mocks.rateLimit.mockResolvedValueOnce({ success: false });
    await expect(
      caller(createDb([OPTED_IN]).db).transcribeSegment({ audio: AUDIO, recordingKey: RECORDING_KEY }),
    ).rejects.toMatchObject({ code: "TOO_MANY_REQUESTS" });

    mocks.readHostedAiAccess.mockResolvedValueOnce({
      allowed: false,
      reason: "subscription_inactive",
      message: "Subscription inactive.",
    });
    await expect(
      caller(createDb([OPTED_IN]).db).transcribeSegment({ audio: AUDIO, recordingKey: RECORDING_KEY }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });

    expect(mocks.transcribeScribeSegment).not.toHaveBeenCalled();
    expect(mocks.recordUsage).not.toHaveBeenCalled();
  });

  it("reserves the shared AI budget before drafting or transcribing in preview", async () => {
    mocks.readHostedAiAccess.mockResolvedValue({ allowed: true, reason: "preview", message: null });
    mocks.reservePreviewAi.mockRejectedValueOnce(new Error("Preview AI limit")).mockRejectedValueOnce(new Error("Preview AI limit"));
    await expect(caller(createDb([OPTED_IN]).db).draftFromTranscript({ transcript: TRANSCRIPT })).rejects.toThrow("Preview AI limit");
    await expect(caller(createDb([OPTED_IN]).db).transcribeSegment({ audio: AUDIO, recordingKey: RECORDING_KEY })).rejects.toThrow("Preview AI limit");
    expect(mocks.draftScribeNote).not.toHaveBeenCalled();
    expect(mocks.transcribeScribeSegment).not.toHaveBeenCalled();
  });

  it("counts one preview AI action for a whole recording, not one per part", async () => {
    mocks.readHostedAiAccess.mockResolvedValue({ allowed: true, reason: "preview", message: null });
    mocks.reservePreviewAi.mockClear();
    await caller(createDb([OPTED_IN]).db).transcribeSegment({ audio: AUDIO, recordingKey: RECORDING_KEY }).catch(() => undefined);
    await caller(createDb([OPTED_IN]).db).transcribeSegment({ audio: AUDIO, recordingKey: RECORDING_KEY }).catch(() => undefined);
    const keys = mocks.reservePreviewAi.mock.calls.map((call) => (call as unknown[])[1]);
    expect(keys).toHaveLength(2);
    expect(keys[0]).toBe(`scribe:recording:${RECORDING_KEY}`);
    expect(keys[1]).toBe(keys[0]);
  });

  it("does not meter a part the provider failed to transcribe", async () => {
    mocks.transcribeScribeSegment.mockRejectedValueOnce(new Error("provider down"));
    const { db, insertValues } = createDb([OPTED_IN]);
    await expect(
      caller(db).transcribeSegment({ audio: AUDIO, recordingKey: RECORDING_KEY }),
    ).rejects.toMatchObject({
      code: "INTERNAL_SERVER_ERROR",
      message: "Could not transcribe that part of the recording.",
    });
    expect(mocks.recordUsage).not.toHaveBeenCalled();
    expect(insertValues).not.toHaveBeenCalled();
  });

  it("reports whether recording is possible", async () => {
    await expect(
      caller(createDb([OPTED_IN]).db).availability(),
    ).resolves.toMatchObject({ canRecord: false, configured: false });
  });
});

describe("microphone permission", () => {
  afterEach(() => {
    vi.resetModules();
  });

  async function permissionsPolicy() {
    vi.resetModules();
    const headers = (await import("@/lib/security-headers.js")) as unknown as {
      securityHeaders: Array<{ key: string; value: string }>;
    };
    return headers.securityHeaders.find(
      (header) => header.key === "Permissions-Policy",
    )?.value;
  }

  it("stays off for the whole app unless Scribe is switched on", async () => {
    vi.stubEnv(SCRIBE_ENABLED_ENV, "false");
    expect(await permissionsPolicy()).toBe(
      "camera=(), microphone=(), geolocation=(), payment=(), usb=(), interest-cohort=()",
    );
    vi.stubEnv(SCRIBE_ENABLED_ENV, "true");
    expect(await permissionsPolicy()).toBe(
      "camera=(), microphone=(self), geolocation=(), payment=(), usb=(), interest-cohort=()",
    );
  });
});
