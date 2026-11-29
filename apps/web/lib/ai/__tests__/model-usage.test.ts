import { describe, expect, it } from "vitest";
import {
  addModelUsage,
  estimateModelCostMicros,
  modelUsageFromSdk,
} from "../model-usage";

describe("model usage ledger entries", () => {
  it("splits thinking from answer tokens and keeps cache reads", () => {
    const usage = modelUsageFromSdk("google/gemini-3.5-flash", {
      inputTokens: 1200,
      inputTokenDetails: {
        noCacheTokens: 200,
        cacheReadTokens: 1000,
        cacheWriteTokens: undefined,
      },
      outputTokens: 500,
      outputTokenDetails: { textTokens: 400, reasoningTokens: 100 },
      totalTokens: 1700,
    });
    expect(usage).toEqual({
      provider: "google",
      model: "gemini-3.5-flash",
      inputTokens: 1200,
      cachedInputTokens: 1000,
      outputTokens: 400,
      thinkingTokens: 100,
      // 200 × 1.5 + 1000 × 0.15 + 500 × 9 micro-dollars.
      estimatedCostMicros: 4950,
    });
  });

  it("prices Flash-Lite as Flash-Lite, not as the full Flash model", () => {
    const tokens = {
      inputTokens: 1_000_000,
      cachedInputTokens: 0,
      outputTokens: 0,
      thinkingTokens: 0,
    };
    expect(estimateModelCostMicros("gemini-3.5-flash-lite", tokens)).toBe(300_000);
    expect(estimateModelCostMicros("gemini-3.5-flash-lite-preview", tokens)).toBe(300_000);
    expect(estimateModelCostMicros("gemini-3.5-flash", tokens)).toBe(1_500_000);
  });

  it("leaves cost unknown for unpriced models or missing token counts", () => {
    expect(modelUsageFromSdk("claude-sonnet-4-6", undefined)).toMatchObject({
      provider: "anthropic",
      inputTokens: null,
      estimatedCostMicros: null,
    });
    expect(
      estimateModelCostMicros("some-new-model", {
        inputTokens: 10,
        cachedInputTokens: null,
        outputTokens: 10,
        thinkingTokens: null,
      }),
    ).toBeNull();
  });

  it("adds two entries for the same model", () => {
    const a = modelUsageFromSdk("gemini-3.5-flash", {
      inputTokens: 100,
      outputTokens: 10,
    } as never);
    const b = modelUsageFromSdk("gemini-3.5-flash", {
      inputTokens: 50,
      outputTokens: 5,
    } as never);
    expect(addModelUsage(a, b)).toMatchObject({
      inputTokens: 150,
      outputTokens: 15,
      estimatedCostMicros: (a.estimatedCostMicros ?? 0) + (b.estimatedCostMicros ?? 0),
    });
  });
});
