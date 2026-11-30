import { describe, expect, it } from "vitest";
import { DEFAULT_RECEPTIONIST_CONFIG, receptionistConfigSchema, receptionistTestChecksSchema } from "@openpims/receptionist";
import { callConfigurationSnapshot, configurationDraft, draftContentReady, phoneNumbersMatch, selectCallConfiguration, testCallCanContinue, testSnapshotMatches } from "../configuration";

const now = new Date("2026-11-30T12:00:00Z");
const draft = configurationDraft({ ...DEFAULT_RECEPTIONIST_CONFIG, greeting: "Draft greeting", hours: "Weekdays 9 to 5", emergencyInstructions: "Call your local emergency clinic.", faqs: [{ question: "Are you accepting clients?", answer: "Call our team to discuss availability." }] });
const config = {
  ...draft, enabled: true, draftRevision: 2, publishedRevision: 1,
  publishedConfig: { ...draft, greeting: "Published greeting" },
  testCallerNumber: "+12025550123", testExpiresAt: new Date(now.getTime() + 60_000), testRevision: 2,
};

describe("receptionist published and tested settings", () => {
  it("uses the published snapshot for every caller outside the exact active test window", () => {
    expect(selectCallConfiguration(config, "+12025550124", now)).toMatchObject({ mode: "live", revision: 1, draft: { greeting: "Published greeting" } });
    expect(selectCallConfiguration(config, null, now)).toMatchObject({ mode: "live", revision: 1 });
    expect(selectCallConfiguration(config, "+12025550123", now)).toMatchObject({ mode: "test", revision: 2, draft: { greeting: "Draft greeting" } });
    expect(selectCallConfiguration(config, "+12025550123", config.testExpiresAt)).toMatchObject({ mode: "live", revision: 1 });
  });
  it("never treats the enabled flag or malformed snapshot as published authority", () => {
    expect(selectCallConfiguration({ ...config, publishedConfig: {} }, "+12025550124", now)).toBeNull();
    expect(selectCallConfiguration({ ...config, publishedRevision: null }, "+12025550124", now)).toBeNull();
    expect(selectCallConfiguration({ ...config, enabled: false }, "+12025550124", now)).toBeNull();
    expect(selectCallConfiguration({ ...config, enabled: false }, "+12025550123", now)?.mode).toBe("test");
  });
  it("revokes test admission and heartbeat on changed revision, cancellation or expiry", () => {
    const call = { callerNumber: "+12025550123", configRevision: 2 };
    expect(testCallCanContinue(config, call, now)).toBe(true);
    expect(testCallCanContinue(config, call, config.testExpiresAt)).toBe(false);
    expect(testCallCanContinue({ ...config, testExpiresAt: null }, call, now)).toBe(false);
    expect(testCallCanContinue({ ...config, draftRevision: 3 }, call, now)).toBe(false);
    expect(selectCallConfiguration({ ...config, enabled: false, draftRevision: 3 }, call.callerNumber, now)).toBeNull();
  });
  it("requires approved content and explicitly checked review items", () => {
    expect(draftContentReady(draft)).toBe(true);
    expect(draftContentReady({ ...draft, emergencyInstructions: " " })).toBe(false);
    expect(draftContentReady({ ...draft, hours: "" })).toBe(false);
    expect(draftContentReady({ ...draft, faqs: [], instructions: "" })).toBe(false);
    expect(receptionistTestChecksSchema.safeParse({ greeting: true, practiceInformation: true, messageCapture: true, handoff: false }).success).toBe(false);
    expect(receptionistTestChecksSchema.safeParse({ greeting: true, practiceInformation: true, messageCapture: true, handoff: true, simulation: true }).success).toBe(false);
    expect(receptionistConfigSchema.safeParse({ ...DEFAULT_RECEPTIONIST_CONFIG, locationId: "00000000-0000-4000-8000-000000000001", faqs: Array.from({ length: 31 }, () => ({ question: "Question", answer: "Answer" })) }).success).toBe(false);
  });
  it("binds approval to the full exact phone set while normalizing publication order", () => {
    const phones = ["+12025550123", "+12025550124"];
    expect(phoneNumbersMatch(phones, [...phones].reverse())).toBe(true);
    expect(phoneNumbersMatch(phones, [phones[0]])).toBe(false);
    expect(phoneNumbersMatch(phones, [phones[0], phones[0]])).toBe(false);
    expect(phoneNumbersMatch([], [])).toBe(false);
    const snapshot = callConfigurationSnapshot(draft, [...phones].reverse());
    expect(testSnapshotMatches(snapshot, draft, phones)).toBe(true);
    expect(testSnapshotMatches(snapshot, draft, [phones[0]!])).toBe(false);
    expect(testSnapshotMatches(draft, draft, phones)).toBe(false);
  });

});
