import { describe, expect, it } from "vitest";
import {
  AGENT_NO_ANSWER_MESSAGE,
  AGENT_OUT_OF_STEPS_MESSAGE,
  agentReplyText,
} from "../reply";

describe("agentReplyText", () => {
  it("returns the answer as written", () => {
    expect(agentReplyText("  Two visits today.  ", "stop")).toBe("Two visits today.");
  });

  it("says so when the run used every step on lookups", () => {
    expect(agentReplyText("", "tool-calls")).toBe(AGENT_OUT_OF_STEPS_MESSAGE);
    expect(agentReplyText("   ", "tool-calls")).toBe(AGENT_OUT_OF_STEPS_MESSAGE);
  });

  it("never returns an empty reply", () => {
    expect(agentReplyText("", "stop")).toBe(AGENT_NO_ANSWER_MESSAGE);
    expect(agentReplyText(null, null)).toBe(AGENT_NO_ANSWER_MESSAGE);
    expect(agentReplyText(undefined, "length")).toBe(AGENT_NO_ANSWER_MESSAGE);
  });
});
