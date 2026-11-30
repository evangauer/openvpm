import { describe, expect, it } from "vitest";
import { DEFAULT_RECEPTIONIST_CONFIG, internalRequestSchema, internalResponseSchema, receptionistConfigSchema } from "@openpims/receptionist";
import { authenticateInternalRequest, canReserveCall, hostedIncludedSeconds, phoneBindings, settlementBudget } from "../policy";

const practiceId = "00000000-0000-4000-8000-000000000001";
const locationId = "00000000-0000-4000-8000-000000000002";
const callId = "00000000-0000-4000-8000-000000000003";
const phoneNumber = "+12025550123";

describe("receptionist trust and usage boundaries", () => {
  it("requires a configured long internal bearer secret, not a browser cookie or prefix", () => {
    const token = "x".repeat(40);
    const env = { RECEPTIONIST_INTERNAL_TOKEN: token };
    expect(authenticateInternalRequest(`Bearer ${token}`, env)).toBe(true);
    expect(authenticateInternalRequest(`Bearer ${token}x`, env)).toBe(false);
    expect(authenticateInternalRequest(`Bearer ${token}`, {})).toBe(false);
    expect(authenticateInternalRequest("Bearer short", { RECEPTIONIST_INTERNAL_TOKEN: "short" })).toBe(false);
    expect(authenticateInternalRequest(token, env)).toBe(false);
    expect(authenticateInternalRequest(null, env)).toBe(false);
  });

  it("fails closed for malformed or ambiguous operator-owned number mappings", () => {
    const binding = { practiceId, locationId, phoneNumber };
    expect(phoneBindings({ RECEPTIONIST_PHONE_BINDINGS: JSON.stringify([binding]) })).toEqual([binding]);
    expect(phoneBindings({ RECEPTIONIST_PHONE_BINDINGS: JSON.stringify([binding, { ...binding, locationId: callId }]) })).toEqual([]);
    expect(phoneBindings({ RECEPTIONIST_PHONE_BINDINGS: "{" })).toEqual([]);
    expect(phoneBindings({ RECEPTIONIST_PHONE_BINDINGS: JSON.stringify([{ ...binding, phoneNumber: "2025550123" }]) })).toEqual([]);
    expect(phoneBindings({ RECEPTIONIST_PHONE_BINDINGS: JSON.stringify([{ ...binding, apiKey: "secret" }]) })).toEqual([]);
  });

  it("never accepts tenant assignment, provider secrets, or unsupported providers in clinic config", () => {
    const config = { ...DEFAULT_RECEPTIONIST_CONFIG, locationId };
    expect(receptionistConfigSchema.parse(config).enabled).toBe(false);
    for (const extra of [{ practiceId }, { phoneNumber }, { apiKey: "secret" }, { provider: "elevenlabs" }]) {
      expect(receptionistConfigSchema.safeParse({ ...config, ...extra }).success).toBe(false);
    }
    expect(receptionistConfigSchema.safeParse({ ...config, maxCallSeconds: 901 }).success).toBe(false);
    expect(receptionistConfigSchema.safeParse({ ...config, transferNumber: "https://example.com" }).success).toBe(false);
  });

  it("requires explicit hosted seconds allowance and reserves the whole permitted call", () => {
    const input = { activeCount: 0, maxConcurrentCalls: 2, usedSeconds: 300, reservedSeconds: 300, requestedSeconds: 300, includedSeconds: 900, hosted: true };
    expect(canReserveCall(input)).toBeNull();
    expect(canReserveCall({ ...input, includedSeconds: 899 })).toBe("voice_allowance_exhausted");
    expect(canReserveCall({ ...input, includedSeconds: null })).toBe("voice_allowance_not_configured");
    expect(canReserveCall({ ...input, activeCount: 2 })).toBe("concurrency_limit");
    expect(canReserveCall({ ...input, includedSeconds: null, hosted: false })).toBeNull();
    for (const raw of ["", "0", "-5", "Infinity", "1e6", "10.5"]) expect(hostedIncludedSeconds({ RECEPTIONIST_HOSTED_INCLUDED_SECONDS: raw })).toBeNull();
    expect(hostedIncludedSeconds({ RECEPTIONIST_HOSTED_INCLUDED_SECONDS: "3600" })).toBe(3600);
  });

  it("does not turn a recovered or unknown call into free usage", () => {
    expect(settlementBudget({ reservedSeconds: 300, elapsedSeconds: 45, usageVerified: false })).toBe(300);
    expect(settlementBudget({ reservedSeconds: 300, elapsedSeconds: 350.1, usageVerified: false })).toBe(351);
    expect(settlementBudget({ reservedSeconds: 300, elapsedSeconds: 80, durationSeconds: 70, usageVerified: true })).toBe(70);
  });

  it("requires confirmed provider termination and bounds worker event payloads", () => {
    const complete = { action: "complete", callId, workerId: "worker-1", leaseToken: "a".repeat(64), reason: "failed", usageVerified: false, providerTerminated: true };
    expect(internalRequestSchema.safeParse(complete).success).toBe(true);
    expect(internalRequestSchema.safeParse({ ...complete, providerTerminated: false }).success).toBe(false);
    expect(internalRequestSchema.safeParse({ ...complete, practiceId }).success).toBe(false);
    const event = { action: "event", callId, workerId: "worker-1", leaseToken: "a".repeat(64), eventId: "event-1", event: { type: "transcript", itemId: "item-1", role: "assistant", text: "" } };
    expect(internalRequestSchema.safeParse(event).success).toBe(true); // A truncation can remove all speech.
    expect(internalRequestSchema.safeParse({ ...event, event: { ...event.event, text: "a".repeat(12001) } }).success).toBe(false);
    expect(internalResponseSchema.safeParse({ status: "denied", reason: "disabled", apiKey: "secret" }).success).toBe(false);
  });
});
