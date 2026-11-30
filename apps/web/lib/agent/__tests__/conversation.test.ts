import { describe, expect, it } from "vitest";
import {
  AGENT_ABSOLUTE_MS,
  AGENT_IDLE_MS,
  AGENT_STORAGE_KEY,
  AGENT_STORAGE_MAX_CHARS,
  clearAgentConversation,
  readAgentConversation,
  writeAgentConversation,
  type SavedAgentConversation,
} from "../conversation";
const scope = "practice:user:3:login-nonce";
const now = 100_000;
function store() {
  const values = new Map<string, string>();
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => {
      values.set(key, value);
    },
    removeItem: (key: string) => {
      values.delete(key);
    },
  };
}
const saved = (): SavedAgentConversation => ({
  version: 1,
  scope,
  createdAt: now,
  lastActivityAt: now,
  messages: [
    { id: 6, role: "assistant", content: "Two pets named Milo were found." },
  ],
  draft: "Show the cat's weight",
  context: { references: [], selectedPatientId: null },
  entities: [],
  interrupted: true,
});
describe("bounded Agent conversation recovery", () => {
  it("restores only the current login and preserves interrupted status without replay inputs", () => {
    const storage = store();
    expect(
      writeAgentConversation(
        storage,
        {
          ...saved(),
          allowWrites: true,
          pendingMutation: { patientId: "wrong" },
          apiToken: "secret",
        } as SavedAgentConversation,
        now,
      ),
    ).toBe(true);
    const restored = readAgentConversation(storage, scope, now + 1)!;
    expect(restored).toEqual(saved());
    expect(storage.getItem(AGENT_STORAGE_KEY)).not.toContain("secret");
    for (const wrong of [
      "other:user:3:login-nonce",
      "practice:other:3:login-nonce",
      "practice:user:4:login-nonce",
      "practice:user:3:other-login",
      null,
    ]) {
      writeAgentConversation(storage, saved(), now);
      expect(readAgentConversation(storage, wrong, now)).toBeNull();
      expect(storage.getItem(AGENT_STORAGE_KEY)).toBeNull();
    }
  });
  it("does not extend expiry on reads and enforces idle and absolute limits", () => {
    const storage = store();
    writeAgentConversation(storage, saved(), now);
    expect(
      readAgentConversation(storage, scope, now + AGENT_IDLE_MS - 1),
    ).not.toBeNull();
    expect(
      readAgentConversation(storage, scope, now + AGENT_IDLE_MS),
    ).toBeNull();
    const active = { ...saved(), lastActivityAt: now + AGENT_ABSOLUTE_MS - 1 };
    writeAgentConversation(storage, active, now + AGENT_ABSOLUTE_MS - 1);
    expect(
      readAgentConversation(storage, scope, now + AGENT_ABSOLUTE_MS),
    ).toBeNull();
  });
  it.each([
    { createdAt: now + 1 },
    { lastActivityAt: now + 1 },
    { lastActivityAt: now - 1 },
    { version: 2 },
    { draft: "x".repeat(2001) },
    { context: { references: [], selectedPatientId: "invalid" } },
  ])("rejects malformed or future data %j", (patch) => {
    const storage = store();
    storage.setItem(
      AGENT_STORAGE_KEY,
      JSON.stringify({ ...saved(), ...patch }),
    );
    expect(readAgentConversation(storage, scope, now)).toBeNull();
  });
  it("bounds serialized size by evicting oldest messages and strips raw tool payloads", () => {
    const storage = store();
    const candidate = saved();
    candidate.messages = Array.from({ length: 20 }, (_, id) => ({
      id,
      role: "assistant",
      content: "x".repeat(12000),
      toolCalls: [{ result: "private-chart" }],
    }));
    expect(writeAgentConversation(storage, candidate, now)).toBe(true);
    const raw = storage.getItem(AGENT_STORAGE_KEY)!;
    expect(raw.length).toBeLessThanOrEqual(AGENT_STORAGE_MAX_CHARS);
    expect(raw).not.toContain("private-chart");
    const restored = readAgentConversation(storage, scope, now)!;
    expect(restored.messages.at(-1)?.id).toBe(19);
    expect(restored.messages.length).toBeLessThan(20);
  });
  it("clears invalid JSON, overlarge data, and fails safely when storage is disabled", () => {
    const storage = store();
    for (const raw of ["{bad", "x".repeat(AGENT_STORAGE_MAX_CHARS + 1)]) {
      storage.setItem(AGENT_STORAGE_KEY, raw);
      expect(readAgentConversation(storage, scope, now)).toBeNull();
    }
    const unavailable = {
      getItem: () => {
        throw new Error("SecurityError");
      },
      setItem: () => {
        throw new Error("QuotaExceeded");
      },
      removeItem: () => {
        throw new Error("SecurityError");
      },
    };
    expect(readAgentConversation(unavailable, scope, now)).toBeNull();
    expect(writeAgentConversation(unavailable, saved(), now)).toBe(false);
    expect(() => clearAgentConversation(unavailable)).not.toThrow();
  });
});
