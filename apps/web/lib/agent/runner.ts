import { reservePreviewAi } from "@/lib/billing/preview-reservations";
import {
  generateText,
  stepCountIs,
  tool,
  type LanguageModel,
  type ToolSet,
} from "ai";
import { createVertex } from "@ai-sdk/google-vertex";
import { createAnthropic } from "@ai-sdk/anthropic";
import { getVercelOidcToken } from "@vercel/oidc";
import { ExternalAccountClient } from "google-auth-library";
import {
  AGENT_TOOLS,
  AgentPracticeNotFoundError,
  practiceTimeZone,
  type AgentTool,
  type AgentToolContext,
} from "./tools";
import { randomUUID } from "node:crypto";
import { recordUsageEvent } from "@/lib/billing/usage";
import { agentReplyText } from "@/lib/agent/reply";
import { formatDateTimeLocalInputForTimeZone } from "@/lib/date-input";
import { modelUsageFromSdk } from "@/lib/ai/model-usage";
import { readHostedAiAccess } from "@/lib/billing/ai-access";
import { assertUsageAvailable } from "@/lib/billing/usage-limits";
import { rateLimit } from "@/lib/rate-limit";
import {
  lockPracticeForExternalSideEffects,
  RECOVERY_HOLD_BLOCK_MESSAGE,
} from "@/lib/recovery-hold";

/**
 * Provider-agnostic agent runner (Vercel AI SDK). The active model is chosen by
 * `AI_MODEL` (falling back to the legacy `AGENT_MODEL`); the provider is inferred
 * from the model id, so the same code runs on Gemini or Claude with only an env
 * change. Each tool already carries a Zod schema, which the AI SDK consumes
 * directly, and the SDK runs the tool-use loop for us up to MAX_ITERATIONS.
 */
const DEFAULT_MODEL = "gemini-3.5-flash";
const MAX_ITERATIONS = 8;
const MAX_OUTPUT_TOKENS = 1024;
export const AGENT_RUN_RATE_WINDOW_MS = 60_000;
export const AGENT_RUN_ACTOR_RATE_LIMIT = 20;
export const AGENT_RUN_PRACTICE_RATE_LIMIT = 120;

const SYSTEM_PROMPT = `You are the OpenVPM Agent, an operations assistant embedded in an open-source veterinary practice management system.

You help practice staff by using the provided tools to read and act on practice data. Guidelines:
- Always use tools to ground answers in real data. Never invent client names, patient records, appointment times, or doses.
- You operate on a single practice's data; you cannot see other practices.
- For any drug dose, use calculate_drug_dose and present it as a reference range that the prescribing clinician must verify. Never present a dose as a final prescribing decision.
- Before booking an appointment, confirm you have the right client and patient (use find_client / get_patient_summary first when ids are not given).
- Be concise and clinical. Surface warnings the tools return.`;

/**
 * The clinic's date, time and time zone. Without them the model cannot tell
 * which day "tomorrow" is, and reads the UTC times of the tools as clinic time.
 */
function clinicTimePrompt(now: Date, timeZone: string | null): string {
  const clinicTime = formatDateTimeLocalInputForTimeZone(now, timeZone);
  const [date, time] = (clinicTime || now.toISOString().slice(0, 16)).split("T");
  const weekday = new Intl.DateTimeFormat("en-US", {
    weekday: "long",
    timeZone: "UTC",
  }).format(new Date(`${date}T00:00:00Z`));
  return `

It is now ${weekday} ${date}, ${time} at the practice (time zone: ${clinicTime ? timeZone : "UTC"}).
- Days and times that staff mention are in the practice's time zone, and so are the ones you tell them.
- Tools return times in UTC (ending in Z). Convert them before you answer, and give tools the exact time with an offset or in UTC.`;
}

export interface AgentToolCall {
  name: string;
  input: unknown;
  result?: unknown;
  error?: string;
}

export interface AgentRunResult {
  text: string;
  toolCalls: AgentToolCall[];
  iterations: number;
  stopReason: string | null;
}

export class AgentNotConfiguredError extends Error {
  constructor() {
    super(
      "OpenVPM Agent is not configured. Configure Google Vertex AI for Gemini, or set ANTHROPIC_API_KEY for an explicit Claude model.",
    );
    this.name = "AgentNotConfiguredError";
  }
}

export class AgentRateLimitedError extends Error {
  constructor(
    public readonly retryAfterSeconds: number,
    public readonly limit: number,
    public readonly resetAt: Date,
  ) {
    super("Too many agent runs. Try again later.");
    this.name = "AgentRateLimitedError";
  }
}

export class AgentRecoveryHoldError extends Error {
  constructor() {
    super(RECOVERY_HOLD_BLOCK_MESSAGE);
    this.name = "AgentRecoveryHoldError";
  }
}

export class AgentBillingAccessError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AgentBillingAccessError";
  }
}

function nonBlank(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

/** Resolve the model id from request override → AI_MODEL → legacy AGENT_MODEL → default. */
export function configuredModelId(override?: string): string {
  return activeModelId(override);
}

function activeModelId(override?: string): string {
  return (
    nonBlank(override) ??
    nonBlank(process.env.AI_MODEL) ??
    nonBlank(process.env.AGENT_MODEL) ??
    DEFAULT_MODEL
  );
}

/** Google (Gemini) vs Anthropic (Claude) inferred from the model id. */
export function isGoogleModel(modelId: string): boolean {
  return /^(google\/|models\/)?gemini/i.test(modelId);
}

export type ThinkingLevel = "minimal" | "low";
type ProviderOptions = NonNullable<
  Parameters<typeof generateText>[0]["providerOptions"]
>;

/**
 * Set how much a Gemini model thinks before answering, explicitly, instead of
 * the model default (thinking tokens are billed as output). "minimal" for
 * transcription, "low" for drafts and the agent. Gemini 3+ takes a thinking
 * level (Pro models have no "minimal"); Gemini 2.x Flash takes a token budget.
 * Other providers do not think unless asked, so they get nothing.
 */
export function thinkingProviderOptions(
  modelId: string,
  level: ThinkingLevel,
): ProviderOptions | undefined {
  if (!isGoogleModel(modelId)) return undefined;
  const id = modelId.replace(/^(google\/|models\/)/i, "").toLowerCase();
  const version = /^gemini-(\d+)(?:\.(\d+))?/.exec(id);
  const major = version ? Number(version[1]) : NaN;
  if (major >= 3) {
    const thinkingLevel = level === "minimal" && id.includes("-pro") ? "low" : level;
    return { google: { thinkingConfig: { thinkingLevel } } };
  }
  if (major === 2 && id.includes("flash")) {
    return {
      google: { thinkingConfig: { thinkingBudget: level === "minimal" ? 0 : 1024 } },
    };
  }
  return undefined;
}

function vertexProject(): string | undefined {
  return nonBlank(process.env.GOOGLE_VERTEX_PROJECT);
}

function vertexLocation(): string | undefined {
  return nonBlank(process.env.GOOGLE_VERTEX_LOCATION);
}

function vertexServiceAccountEmail(): string | undefined {
  return nonBlank(process.env.GCP_SERVICE_ACCOUNT_EMAIL);
}

function vertexProjectNumber(): string | undefined {
  return nonBlank(process.env.GCP_PROJECT_NUMBER);
}

function vertexWorkloadIdentityPoolId(): string | undefined {
  return nonBlank(process.env.GCP_WORKLOAD_IDENTITY_POOL_ID);
}

function vertexWorkloadIdentityProviderId(): string | undefined {
  return nonBlank(process.env.GCP_WORKLOAD_IDENTITY_POOL_PROVIDER_ID);
}

function vertexFallbackClientEmail(): string | undefined {
  return nonBlank(process.env.GOOGLE_CLIENT_EMAIL);
}

function vertexPrivateKey(): string | undefined {
  return nonBlank(process.env.GOOGLE_PRIVATE_KEY)?.replace(/\\n/g, "\n");
}

/**
 * Vertex AI express mode: one API key instead of an identity boundary. For
 * local development only, so it is ignored in a production build: clinic data
 * goes through an OIDC or service account boundary, which also always takes
 * precedence here.
 */
function vertexApiKey(): string | undefined {
  if (process.env.NODE_ENV === "production") return undefined;
  return nonBlank(process.env.GOOGLE_VERTEX_API_KEY);
}

function anthropicApiKey(): string | undefined {
  return nonBlank(process.env.ANTHROPIC_API_KEY);
}

function hasVertexOidcConfiguration(): boolean {
  return Boolean(
    vertexProject() &&
    vertexLocation() &&
    vertexProjectNumber() &&
    vertexServiceAccountEmail() &&
    vertexWorkloadIdentityPoolId() &&
    vertexWorkloadIdentityProviderId(),
  );
}

function hasVertexServiceAccountConfiguration(): boolean {
  return Boolean(
    vertexProject() &&
    vertexLocation() &&
    vertexFallbackClientEmail() &&
    vertexPrivateKey(),
  );
}

function hasVertexConfiguration(): boolean {
  return (
    hasVertexOidcConfiguration() ||
    hasVertexServiceAccountConfiguration() ||
    Boolean(vertexApiKey())
  );
}

function hasProviderConfiguration(modelId: string): boolean {
  return isGoogleModel(modelId)
    ? hasVertexConfiguration()
    : Boolean(anthropicApiKey());
}

/** Whether the configured provider has a complete authentication boundary. */
export function isAgentConfigured(): boolean {
  return hasProviderConfiguration(activeModelId());
}

/**
 * Resolve the configured AI SDK model instance for one-shot generations
 * (e.g. SOAP drafts) that share the agent's provider/model configuration.
 * Throws AgentNotConfiguredError when no provider authentication is set.
 */
export function configuredModel(modelIdOverride?: string): LanguageModel {
  const modelId = activeModelId(modelIdOverride);
  if (!hasProviderConfiguration(modelId)) throw new AgentNotConfiguredError();
  return resolveModel(modelId);
}

/**
 * Whether the model that would be used (override, else the configured one)
 * accepts audio input and has its provider configured. Only Gemini models take
 * audio today.
 */
export function isAudioModelConfigured(modelIdOverride?: string): boolean {
  const modelId = activeModelId(modelIdOverride);
  return isGoogleModel(modelId) && hasProviderConfiguration(modelId);
}

/** Build an AI SDK model instance for the given model id. */
function resolveModel(modelId: string) {
  if (isGoogleModel(modelId)) {
    if (
      !hasVertexOidcConfiguration() &&
      !hasVertexServiceAccountConfiguration()
    ) {
      // An empty key stops the SDK from reading GOOGLE_VERTEX_API_KEY itself,
      // so a production build never falls into express mode.
      const express = createVertex({ apiKey: vertexApiKey() ?? "" });
      return express(modelId.replace(/^(google\/|models\/)/, ""));
    }
    const googleAuthOptions = hasVertexOidcConfiguration()
      ? vertexOidcAuthOptions()
      : {
          credentials: {
            client_email: vertexFallbackClientEmail(),
            private_key: vertexPrivateKey(),
          },
        };
    const vertex = createVertex({
      // Without this the SDK reads GOOGLE_VERTEX_API_KEY from the environment
      // and, if set, silently uses it instead of the identity boundary.
      apiKey: "",
      project: vertexProject(),
      location: vertexLocation(),
      googleAuthOptions,
    });
    return vertex(modelId.replace(/^(google\/|models\/)/, ""));
  }
  const anthropic = createAnthropic({ apiKey: anthropicApiKey() });
  return anthropic(modelId.replace(/^anthropic\//, ""));
}

function vertexOidcAuthOptions() {
  const serviceAccountEmail = vertexServiceAccountEmail();
  const authClient = ExternalAccountClient.fromJSON({
    type: "external_account",
    audience: `//iam.googleapis.com/projects/${vertexProjectNumber()}/locations/global/workloadIdentityPools/${vertexWorkloadIdentityPoolId()}/providers/${vertexWorkloadIdentityProviderId()}`,
    subject_token_type: "urn:ietf:params:oauth:token-type:jwt",
    token_url: "https://sts.googleapis.com/v1/token",
    service_account_impersonation_url: `https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/${serviceAccountEmail}:generateAccessToken`,
    subject_token_supplier: {
      getSubjectToken: async () => getVercelOidcToken(),
    },
  });
  if (!authClient) throw new AgentNotConfiguredError();
  return { authClient, projectId: vertexProject() };
}

function retryAfterSeconds(resetAt: Date): number {
  return Math.max(1, Math.ceil((resetAt.getTime() - Date.now()) / 1000));
}

function hasApiScope(scopes: string[], required: string): boolean {
  return scopes.includes("*") || scopes.includes(required);
}

function missingToolApiScopes(
  toolDef: AgentTool,
  apiKeyScopes: string[] | undefined,
): string[] {
  if (!apiKeyScopes) return [];
  return (toolDef.requiredApiScopes ?? []).filter(
    (scope) => !hasApiScope(apiKeyScopes, scope),
  );
}

async function enforceAgentRunRateLimitBucket(input: {
  key: string;
  limit: number;
  logContext: string;
}): Promise<void> {
  let result: Awaited<ReturnType<typeof rateLimit>>;
  try {
    result = await rateLimit({
      key: input.key,
      limit: input.limit,
      windowMs: AGENT_RUN_RATE_WINDOW_MS,
    });
  } catch (err) {
    console.error(`[agent.${input.logContext}] rate limit failed:`, err);
    const resetAt = new Date(Date.now() + AGENT_RUN_RATE_WINDOW_MS);
    throw new AgentRateLimitedError(
      retryAfterSeconds(resetAt),
      input.limit,
      resetAt,
    );
  }

  if (!result.success) {
    throw new AgentRateLimitedError(
      retryAfterSeconds(result.resetAt),
      input.limit,
      result.resetAt,
    );
  }
}

async function enforceAgentRunRateLimit(ctx: AgentToolContext): Promise<void> {
  await enforceAgentRunRateLimitBucket({
    key: `agent-run:${ctx.practiceId}:actor:${ctx.userId}`,
    limit: AGENT_RUN_ACTOR_RATE_LIMIT,
    logContext: "actor",
  });

  await enforceAgentRunRateLimitBucket({
    key: `agent-run:${ctx.practiceId}:practice`,
    limit: AGENT_RUN_PRACTICE_RATE_LIMIT,
    logContext: "practice",
  });
}

/**
 * Build the AI SDK tool set from AGENT_TOOLS. Write tools are gated behind
 * `allowWrites`; every call (and any error) is captured into `sink` so the
 * caller can report exactly what the agent did, mirroring the prior runner.
 */
function buildToolSet(
  ctx: AgentToolContext,
  allowWrites: boolean,
  apiKeyScopes: string[] | undefined,
  sink: AgentToolCall[],
): ToolSet {
  const entries = AGENT_TOOLS.map(
    (t) =>
      [
        t.name,
        tool({
          description: t.description,
          inputSchema: t.zod,
          execute: async (args: unknown) => {
            const call: AgentToolCall = { name: t.name, input: args };
            try {
              if (!t.readOnly && !allowWrites) {
                call.error = "Write tools are disabled for this run.";
              } else {
                const missingScopes = missingToolApiScopes(t, apiKeyScopes);
                if (missingScopes.length > 0) {
                  call.error = `Tool requires API key scope${
                    missingScopes.length === 1 ? "" : "s"
                  }: ${missingScopes.join(", ")}.`;
                } else {
                  call.result = await t.execute(args, ctx);
                }
              }
            } catch (e) {
              if (e instanceof AgentPracticeNotFoundError) {
                throw e;
              }
              call.error =
                e instanceof Error ? e.message : "Tool execution failed";
            }
            sink.push(call);
            return call.error ? { error: call.error } : call.result;
          },
        }),
      ] as const,
  );
  return Object.fromEntries(entries) as ToolSet;
}

/**
 * Run the OpenVPM Agent against a natural-language instruction. Executes a
 * tool-use loop scoped to the caller's practice. Write tools are gated behind
 * `allowWrites` (default false) so a read-only run can never mutate data.
 */
export async function runAgent(opts: {
  instruction: string;
  context: AgentToolContext;
  allowWrites?: boolean;
  apiKeyScopes?: string[];
  model?: string;
  /** Prior conversation turns, oldest first, for multi-turn chat context. */
  history?: Array<{ role: "user" | "assistant"; content: string }>;
}): Promise<AgentRunResult> {
  const modelId = activeModelId(opts.model);
  if (!hasProviderConfiguration(modelId)) throw new AgentNotConfiguredError();
  if (
    !(await lockPracticeForExternalSideEffects(
      opts.context.db,
      opts.context.practiceId,
    ))
  ) {
    throw new AgentRecoveryHoldError();
  }

  // Re-read entitlement only after taking the practice share lock that remains
  // held through the provider call. A concurrent Stripe lifecycle update must
  // therefore commit before this decision or wait until no Gemini call can be
  // started under the old state.
  const aiAccess = await readHostedAiAccess(
    opts.context.db,
    opts.context.practiceId,
  );
  if (!aiAccess) throw new AgentPracticeNotFoundError();
  if (!aiAccess.allowed) {
    throw new AgentBillingAccessError(
      aiAccess.message ?? "OpenVPM AI is not available.",
    );
  }

  // A trial stops at its AI action cap (paid plans are billed for overage).
  await assertUsageAvailable(opts.context.db, opts.context.practiceId, "ai_action");

  const allowWrites = opts.allowWrites ?? false;
  await enforceAgentRunRateLimit(opts.context);

  if (aiAccess.reason === "preview") await reservePreviewAi(opts.context.practiceId);
  const timeZone = await practiceTimeZone(opts.context);
  const toolCalls: AgentToolCall[] = [];
  // A conversation (with history) uses `messages`; a one-shot run uses `prompt`.
  const messagesInput =
    opts.history && opts.history.length > 0
      ? {
          messages: [
            ...opts.history.map((m) => ({ role: m.role, content: m.content })),
            { role: "user" as const, content: opts.instruction },
          ],
        }
      : { prompt: opts.instruction };
  const result = await generateText({
    model: resolveModel(modelId),
    system: SYSTEM_PROMPT + clinicTimePrompt(new Date(), timeZone),
    ...messagesInput,
    tools: buildToolSet(
      opts.context,
      allowWrites,
      opts.apiKeyScopes,
      toolCalls,
    ),
    stopWhen: stepCountIs(MAX_ITERATIONS),
    maxOutputTokens: MAX_OUTPUT_TOKENS,
    providerOptions: thinkingProviderOptions(modelId, "low"),
  });

  // One successful request is one AI action (no-op on self-host). Written in
  // the run's own transaction, so a run that rolls back is never charged.
  await recordUsageEvent(
    opts.context.db,
    {
      practiceId: opts.context.practiceId,
      feature: "agent",
      sourceKey: `agent:${randomUUID()}`,
      model: modelUsageFromSdk(modelId, result.totalUsage ?? result.usage),
    },
    { afterCommit: opts.context.postCommitEffect },
  );

  return {
    text: agentReplyText(result.text, result.finishReason),
    toolCalls,
    iterations: result.steps.length,
    stopReason: result.finishReason ?? null,
  };
}

/** Names of tools the agent can use, for surfacing in the UI/docs. */
export const AGENT_TOOL_NAMES = AGENT_TOOLS.map((t) => t.name);
