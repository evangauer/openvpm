import type { LanguageModelUsage } from "ai";

/**
 * Token usage and an internal cost estimate for one AI provider response,
 * written to the usage ledger so the operator can compare provider cost with
 * what a clinic is charged. Never shown to clinics and never used to bill.
 */

export type ModelProvider = "google" | "anthropic" | "speech_server";

export interface ModelUsage {
  provider: ModelProvider;
  model: string;
  inputTokens: number | null;
  cachedInputTokens: number | null;
  outputTokens: number | null;
  thinkingTokens: number | null;
  /** Millionths of a US dollar; null when the model's price is unknown. */
  estimatedCostMicros: number | null;
}

/** USD per million tokens. Estimates; update when provider pricing changes. */
interface TokenPrice {
  input: number;
  cachedInput: number;
  output: number;
}

/**
 * List prices of the models OpenVPM defaults to. Audio input is billed at the
 * input rate on these models. Thinking tokens are billed as output.
 * Longest matching prefix wins, so "-lite" models never match the full model.
 */
const MODEL_PRICES: Record<string, TokenPrice> = {
  "gemini-3.5-flash": { input: 1.5, cachedInput: 0.15, output: 9 },
  "gemini-3.5-flash-lite": { input: 0.3, cachedInput: 0.03, output: 2.5 },
  "gemini-2.5-flash": { input: 0.3, cachedInput: 0.03, output: 2.5 },
  "gemini-2.5-flash-lite": { input: 0.1, cachedInput: 0.01, output: 0.4 },
};

export function normalizeModelId(modelId: string): string {
  return modelId.trim().replace(/^(google\/|models\/|anthropic\/)/i, "").toLowerCase();
}

export function modelProvider(modelId: string): ModelProvider {
  return /^gemini/i.test(normalizeModelId(modelId)) ? "google" : "anthropic";
}

function priceFor(modelId: string): TokenPrice | null {
  const id = normalizeModelId(modelId);
  let best: { key: string; price: TokenPrice } | null = null;
  for (const [key, price] of Object.entries(MODEL_PRICES)) {
    const matches = id === key || id.startsWith(`${key}-`) || id.startsWith(`${key}@`);
    if (matches && (!best || key.length > best.key.length)) best = { key, price };
  }
  return best?.price ?? null;
}

function count(value: number | undefined | null): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? Math.round(value)
    : null;
}

export function estimateModelCostMicros(
  modelId: string,
  tokens: {
    inputTokens: number | null;
    cachedInputTokens: number | null;
    outputTokens: number | null;
    thinkingTokens: number | null;
  },
): number | null {
  const price = priceFor(modelId);
  if (!price || tokens.inputTokens === null) return null;
  const cached = Math.min(tokens.cachedInputTokens ?? 0, tokens.inputTokens);
  const uncached = tokens.inputTokens - cached;
  const output = (tokens.outputTokens ?? 0) + (tokens.thinkingTokens ?? 0);
  // USD per million tokens × tokens = micro-dollars.
  return Math.round(
    uncached * price.input + cached * price.cachedInput + output * price.output,
  );
}

/** Build a ledger entry from an AI SDK usage object (total across steps). */
export function modelUsageFromSdk(
  modelId: string,
  usage: LanguageModelUsage | undefined,
): ModelUsage {
  const thinkingTokens = count(
    usage?.outputTokenDetails?.reasoningTokens ?? usage?.reasoningTokens,
  );
  const totalOutput = count(usage?.outputTokens);
  const textTokens = count(usage?.outputTokenDetails?.textTokens);
  const outputTokens =
    textTokens ??
    (totalOutput === null ? null : Math.max(0, totalOutput - (thinkingTokens ?? 0)));
  const tokens = {
    inputTokens: count(usage?.inputTokens),
    cachedInputTokens: count(
      usage?.inputTokenDetails?.cacheReadTokens ?? usage?.cachedInputTokens,
    ),
    outputTokens,
    thinkingTokens,
  };
  const model = normalizeModelId(modelId);
  return {
    provider: modelProvider(model),
    model: model.slice(0, 100),
    ...tokens,
    estimatedCostMicros: estimateModelCostMicros(model, tokens),
  };
}

/** Add two ledger entries for the same model (e.g. retries within one action). */
export function addModelUsage(a: ModelUsage, b: ModelUsage): ModelUsage {
  const sum = (x: number | null, y: number | null) =>
    x === null && y === null ? null : (x ?? 0) + (y ?? 0);
  return {
    provider: a.provider,
    model: a.model,
    inputTokens: sum(a.inputTokens, b.inputTokens),
    cachedInputTokens: sum(a.cachedInputTokens, b.cachedInputTokens),
    outputTokens: sum(a.outputTokens, b.outputTokens),
    thinkingTokens: sum(a.thinkingTokens, b.thinkingTokens),
    estimatedCostMicros: sum(a.estimatedCostMicros, b.estimatedCostMicros),
  };
}
