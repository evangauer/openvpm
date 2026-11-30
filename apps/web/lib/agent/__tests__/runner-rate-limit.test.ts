import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  AGENT_RUN_ACTOR_RATE_LIMIT,
  AGENT_RUN_PRACTICE_RATE_LIMIT,
  AGENT_RUN_RATE_WINDOW_MS,
  AgentNotConfiguredError,
  AgentBillingAccessError,
  AgentRateLimitedError,
  AgentRecoveryHoldError,
  runAgent,
} from "../runner";

const mocks = vi.hoisted(() => {
  const anthropicModel = vi.fn((modelId: string) => ({
    provider: "anthropic",
    modelId,
  }));
  const vertexModel = vi.fn((modelId: string) => ({
    provider: "google-vertex",
    modelId,
  }));
  const oidcAuthClient = { provider: "google-oidc" };

  return {
    anthropicModel,
    vertexModel,
    createAnthropic: vi.fn(() => anthropicModel),
    createVertex: vi.fn(() => vertexModel),
    externalAccountFromJson: vi.fn((_config: unknown) => oidcAuthClient),
    getVercelOidcToken: vi.fn(async () => "signed-vercel-token"),
    oidcAuthClient,
    generateText: vi.fn(),
    resolveAgentReferences: vi.fn(async () => [] as unknown[]),
    stepCountIs: vi.fn((count: number) => ({ count })),
    tool: vi.fn((definition: unknown) => definition),
    rateLimit: vi.fn(),
    recordUsage: vi.fn(),
    assertUsageAvailable: vi.fn(async () => undefined),
    readHostedAiAccess: vi.fn(),
    lockPracticeForExternalSideEffects: vi.fn(async () => true),
  };
});

vi.mock("../context-server", () => ({
  resolveAgentReferences: mocks.resolveAgentReferences,
}));

vi.mock("ai", () => ({
  generateText: mocks.generateText,
  stepCountIs: mocks.stepCountIs,
  tool: mocks.tool,
}));

vi.mock("@ai-sdk/anthropic", () => ({
  createAnthropic: mocks.createAnthropic,
}));

vi.mock("@ai-sdk/google-vertex", () => ({
  createVertex: mocks.createVertex,
}));

vi.mock("@vercel/oidc", () => ({
  getVercelOidcToken: mocks.getVercelOidcToken,
}));

vi.mock("google-auth-library", () => ({
  ExternalAccountClient: { fromJSON: mocks.externalAccountFromJson },
}));

vi.mock("@/lib/rate-limit", () => ({
  rateLimit: mocks.rateLimit,
}));

vi.mock("@/lib/billing/usage", () => ({
  recordUsageEvent: mocks.recordUsage,
}));

vi.mock("@/lib/billing/usage-limits", () => ({
  assertUsageAvailable: mocks.assertUsageAvailable,
}));

vi.mock("@/lib/billing/ai-access", () => ({
  readHostedAiAccess: mocks.readHostedAiAccess,
}));

vi.mock("@/lib/recovery-hold", () => ({
  RECOVERY_HOLD_BLOCK_MESSAGE: "recovery hold",
  lockPracticeForExternalSideEffects: mocks.lockPracticeForExternalSideEffects,
}));

const resetAt = new Date("2099-01-01T00:00:00.000Z");
const context = {
  db: {} as never,
  practiceId: "practice-1",
  userId: "user-1",
};

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

beforeEach(() => {
  mocks.resolveAgentReferences.mockReset().mockResolvedValue([]);
  vi.stubEnv("AI_MODEL", "claude-sonnet-4-6");
  vi.stubEnv("ANTHROPIC_API_KEY", "sk-ant-test");

  mocks.rateLimit.mockResolvedValue({
    success: true,
    remaining: 19,
    resetAt,
  });
  mocks.lockPracticeForExternalSideEffects.mockResolvedValue(true);
  mocks.readHostedAiAccess.mockResolvedValue({
    allowed: true,
    reason: "allowed",
    message: null,
  });
  mocks.generateText.mockResolvedValue({
    text: " Done ",
    steps: [{}],
    finishReason: "stop",
  });
});

afterEach(() => {
  vi.clearAllMocks();
  vi.unstubAllEnvs();
});

describe("runAgent rate limiting", () => {
  it("builds Gemini through Vercel OIDC workload identity federation", async () => {
    vi.stubEnv("AI_MODEL", "google/gemini-3.5-flash");
    vi.stubEnv("ANTHROPIC_API_KEY", "");
    vi.stubEnv("GOOGLE_VERTEX_PROJECT", "openvpm-ai");
    vi.stubEnv("GOOGLE_VERTEX_LOCATION", "global");
    vi.stubEnv("GCP_PROJECT_NUMBER", "123456789012");
    vi.stubEnv(
      "GCP_SERVICE_ACCOUNT_EMAIL",
      "vertex@openvpm-ai.iam.gserviceaccount.com",
    );
    vi.stubEnv("GCP_WORKLOAD_IDENTITY_POOL_ID", "vercel");
    vi.stubEnv("GCP_WORKLOAD_IDENTITY_POOL_PROVIDER_ID", "vercel");

    await runAgent({ instruction: "Summarize today", context });

    expect(mocks.createVertex).toHaveBeenCalledWith({
      apiKey: "",
      project: "openvpm-ai",
      location: "global",
      googleAuthOptions: {
        authClient: mocks.oidcAuthClient,
        projectId: "openvpm-ai",
      },
    });
    expect(mocks.externalAccountFromJson).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "external_account",
        audience:
          "//iam.googleapis.com/projects/123456789012/locations/global/workloadIdentityPools/vercel/providers/vercel",
        subject_token_type: "urn:ietf:params:oauth:token-type:jwt",
        token_url: "https://sts.googleapis.com/v1/token",
        service_account_impersonation_url:
          "https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/vertex@openvpm-ai.iam.gserviceaccount.com:generateAccessToken",
        subject_token_supplier: {
          getSubjectToken: expect.any(Function),
        },
      }),
    );
    const authConfig = mocks.externalAccountFromJson.mock.calls[0]?.[0] as {
      subject_token_supplier: { getSubjectToken: () => Promise<string> };
    };
    await expect(
      authConfig.subject_token_supplier.getSubjectToken(),
    ).resolves.toBe("signed-vercel-token");
    expect(mocks.vertexModel).toHaveBeenCalledWith("gemini-3.5-flash");
    expect(mocks.createAnthropic).not.toHaveBeenCalled();
  });

  it("does not call the model provider while the practice is held", async () => {
    mocks.lockPracticeForExternalSideEffects.mockResolvedValueOnce(false);

    await expect(
      runAgent({ instruction: "Summarize today", context }),
    ).rejects.toBeInstanceOf(AgentRecoveryHoldError);

    expect(mocks.rateLimit).not.toHaveBeenCalled();
    expect(mocks.generateText).not.toHaveBeenCalled();
    expect(mocks.recordUsage).not.toHaveBeenCalled();
  });

  it("checks actor and practice buckets before calling the provider", async () => {
    const result = await runAgent({
      instruction: "Summarize today's schedule",
      context,
    });

    expect(result).toMatchObject({
      text: "Done",
      iterations: 1,
      stopReason: "stop",
    });
    expect(mocks.rateLimit).toHaveBeenNthCalledWith(1, {
      key: "agent-run:practice-1:actor:user-1",
      limit: AGENT_RUN_ACTOR_RATE_LIMIT,
      windowMs: AGENT_RUN_RATE_WINDOW_MS,
    });
    expect(mocks.rateLimit).toHaveBeenNthCalledWith(2, {
      key: "agent-run:practice-1:practice",
      limit: AGENT_RUN_PRACTICE_RATE_LIMIT,
      windowMs: AGENT_RUN_RATE_WINDOW_MS,
    });
    expect(mocks.generateText).toHaveBeenCalledWith(
      expect.objectContaining({
        prompt: "Summarize today's schedule",
      }),
    );
    // One request is one AI action, written in the run's own transaction.
    expect(mocks.recordUsage).toHaveBeenCalledWith(
      context.db,
      expect.objectContaining({
        practiceId: "practice-1",
        feature: "agent",
        sourceKey: expect.stringMatching(/^agent:/),
        model: expect.objectContaining({
          provider: "anthropic",
          model: "claude-sonnet-4-6",
        }),
      }),
      { afterCommit: undefined },
    );
  });

  it("stops a trial at its AI action cap before calling the provider", async () => {
    const capped = Object.assign(
      new Error("Your free trial includes 100 AI actions."),
      {
        name: "UsageCapReachedError",
      },
    );
    mocks.assertUsageAvailable.mockRejectedValueOnce(capped);

    await expect(
      runAgent({ instruction: "Summarize today's schedule", context }),
    ).rejects.toBe(capped);
    expect(mocks.assertUsageAvailable).toHaveBeenCalledWith(
      context.db,
      "practice-1",
      "ai_action",
    );
    expect(mocks.rateLimit).not.toHaveBeenCalled();
    expect(mocks.generateText).not.toHaveBeenCalled();
    expect(mocks.recordUsage).not.toHaveBeenCalled();
  });

  it("asks Gemini for a low thinking level and records its token usage", async () => {
    vi.stubEnv("AI_MODEL", "gemini-3.5-flash");
    vi.stubEnv("GOOGLE_VERTEX_API_KEY", "dev-key");
    mocks.generateText.mockResolvedValueOnce({
      text: "Done",
      steps: [{}],
      finishReason: "stop",
      totalUsage: {
        inputTokens: 2000,
        outputTokens: 300,
        outputTokenDetails: { textTokens: 200, reasoningTokens: 100 },
      },
    });

    await runAgent({ instruction: "Summarize today's schedule", context });

    expect(mocks.generateText).toHaveBeenCalledWith(
      expect.objectContaining({
        providerOptions: {
          google: { thinkingConfig: { thinkingLevel: "low" } },
        },
      }),
    );
    expect(mocks.recordUsage).toHaveBeenCalledWith(
      context.db,
      expect.objectContaining({
        model: expect.objectContaining({
          provider: "google",
          inputTokens: 2000,
          outputTokens: 200,
          thinkingTokens: 100,
          // 2000 × $1.50/M + 300 × $9/M = $0.0057
          estimatedCostMicros: 5700,
        }),
      }),
      expect.anything(),
    );
  });

  it("waits for hosted usage recording before returning a successful run", async () => {
    const usage = deferred();
    mocks.recordUsage.mockReturnValueOnce(usage.promise);

    let settled = false;
    const runPromise = runAgent({
      instruction: "Summarize today's schedule",
      context,
    }).then((result) => {
      settled = true;
      return result;
    });

    await Promise.resolve();
    expect(settled).toBe(false);

    usage.resolve();
    await expect(runPromise).resolves.toMatchObject({
      text: "Done",
      iterations: 1,
      stopReason: "stop",
    });
  });

  it("blocks API-key write tools that are missing their resource scope", async () => {
    mocks.generateText.mockImplementationOnce(async (opts: unknown) => {
      const tools = (
        opts as {
          tools: {
            book_appointment: {
              execute: (args: unknown) => Promise<unknown>;
            };
          };
        }
      ).tools;
      await tools.book_appointment.execute({});
      return {
        text: " Could not book. ",
        steps: [{}],
        finishReason: "stop",
      };
    });

    const result = await runAgent({
      instruction: "Book an appointment for tomorrow",
      allowWrites: true,
      apiKeyScopes: ["agent:run", "agent:write"],
      context,
    });

    expect(result).toMatchObject({
      text: "Could not book.",
      toolCalls: [
        {
          name: "book_appointment",
          input: {},
          error: "Tool requires API key scope: appointments:write.",
        },
      ],
    });
  });

  it("blocks actor overages before practice checks, provider calls, or billing usage", async () => {
    mocks.rateLimit.mockResolvedValueOnce({
      success: false,
      remaining: 0,
      resetAt,
    });

    await expect(
      runAgent({ instruction: "Find overdue invoices", context }),
    ).rejects.toMatchObject({
      limit: AGENT_RUN_ACTOR_RATE_LIMIT,
      resetAt,
    });

    expect(mocks.rateLimit).toHaveBeenCalledTimes(1);
    expect(mocks.generateText).not.toHaveBeenCalled();
    expect(mocks.recordUsage).not.toHaveBeenCalled();
  });

  it("fails closed before provider calls when the actor limiter is unavailable", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-06-30T05:00:00.000Z"));
    const consoleError = vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);
    mocks.rateLimit.mockRejectedValueOnce(new Error("rate limiter down"));
    const expectedResetAt = new Date("2026-06-30T05:01:00.000Z");

    try {
      await expect(
        runAgent({ instruction: "Find overdue invoices", context }),
      ).rejects.toMatchObject({
        limit: AGENT_RUN_ACTOR_RATE_LIMIT,
        retryAfterSeconds: 60,
        resetAt: expectedResetAt,
      });

      expect(consoleError).toHaveBeenCalledWith(
        "[agent.actor] rate limit failed:",
        expect.any(Error),
      );
      expect(mocks.rateLimit).toHaveBeenCalledTimes(1);
      expect(mocks.rateLimit).toHaveBeenCalledWith({
        key: "agent-run:practice-1:actor:user-1",
        limit: AGENT_RUN_ACTOR_RATE_LIMIT,
        windowMs: AGENT_RUN_RATE_WINDOW_MS,
      });
      expect(mocks.generateText).not.toHaveBeenCalled();
      expect(mocks.recordUsage).not.toHaveBeenCalled();
    } finally {
      consoleError.mockRestore();
      vi.useRealTimers();
    }
  });

  it("blocks practice-wide overages before provider calls or billing usage", async () => {
    mocks.rateLimit
      .mockResolvedValueOnce({ success: true, remaining: 19, resetAt })
      .mockResolvedValueOnce({ success: false, remaining: 0, resetAt });

    await expect(
      runAgent({ instruction: "Find overdue invoices", context }),
    ).rejects.toMatchObject({
      limit: AGENT_RUN_PRACTICE_RATE_LIMIT,
      resetAt,
    });

    expect(mocks.rateLimit).toHaveBeenCalledTimes(2);
    expect(mocks.generateText).not.toHaveBeenCalled();
    expect(mocks.recordUsage).not.toHaveBeenCalled();
  });

  it("fails closed before provider calls when the practice limiter is unavailable", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-06-30T05:00:00.000Z"));
    const consoleError = vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);
    mocks.rateLimit
      .mockResolvedValueOnce({ success: true, remaining: 19, resetAt })
      .mockRejectedValueOnce(new Error("rate limiter down"));
    const expectedResetAt = new Date("2026-06-30T05:01:00.000Z");

    try {
      await expect(
        runAgent({ instruction: "Find overdue invoices", context }),
      ).rejects.toMatchObject({
        limit: AGENT_RUN_PRACTICE_RATE_LIMIT,
        retryAfterSeconds: 60,
        resetAt: expectedResetAt,
      });

      expect(consoleError).toHaveBeenCalledWith(
        "[agent.practice] rate limit failed:",
        expect.any(Error),
      );
      expect(mocks.rateLimit).toHaveBeenNthCalledWith(1, {
        key: "agent-run:practice-1:actor:user-1",
        limit: AGENT_RUN_ACTOR_RATE_LIMIT,
        windowMs: AGENT_RUN_RATE_WINDOW_MS,
      });
      expect(mocks.rateLimit).toHaveBeenNthCalledWith(2, {
        key: "agent-run:practice-1:practice",
        limit: AGENT_RUN_PRACTICE_RATE_LIMIT,
        windowMs: AGENT_RUN_RATE_WINDOW_MS,
      });
      expect(mocks.generateText).not.toHaveBeenCalled();
      expect(mocks.recordUsage).not.toHaveBeenCalled();
    } finally {
      consoleError.mockRestore();
      vi.useRealTimers();
    }
  });

  it("does not spend rate-limit buckets when the agent provider key is blank", async () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "   ");

    await expect(
      runAgent({ instruction: "Find overdue invoices", context }),
    ).rejects.toBeInstanceOf(AgentNotConfiguredError);

    expect(mocks.rateLimit).not.toHaveBeenCalled();
    expect(mocks.generateText).not.toHaveBeenCalled();
  });

  it("rechecks card-backed AI access under the provider-call practice lock", async () => {
    mocks.readHostedAiAccess.mockResolvedValueOnce({
      allowed: false,
      reason: "billing_setup_required",
      message: "Add a card to your trial to try OpenVPM AI.",
    });

    await expect(
      runAgent({ instruction: "Summarize today", context }),
    ).rejects.toBeInstanceOf(AgentBillingAccessError);

    expect(mocks.lockPracticeForExternalSideEffects).toHaveBeenCalledTimes(1);
    expect(mocks.readHostedAiAccess).toHaveBeenCalledWith(
      context.db,
      context.practiceId,
    );
    expect(mocks.rateLimit).not.toHaveBeenCalled();
    expect(mocks.generateText).not.toHaveBeenCalled();
    expect(mocks.recordUsage).not.toHaveBeenCalled();
  });
});

describe("structured chat grounding and write targets", () => {
  const pet1 = "11111111-1111-4111-8111-111111111111",
    pet2 = "22222222-2222-4222-8222-222222222222";
  const entities = [
    {
      kind: "patient",
      id: pet1,
      patientId: pet1,
      tool: "find_patients",
      label: "Milo",
      ownerName: "First household",
      species: "canine",
    },
    {
      kind: "patient",
      id: pet2,
      patientId: pet2,
      tool: "find_patients",
      label: "Milo",
      ownerName: "Second household",
      species: "feline",
    },
  ];
  it("passes freshly resolved typed identities without requiring UUIDs in previous prose", async () => {
    mocks.resolveAgentReferences.mockResolvedValue(entities);
    await runAgent({
      instruction: "Show the cat's most recent weight",
      context,
      requireSelectedPatient: true,
      history: [
        {
          role: "assistant",
          content: "There are two pets named Milo. Which do you mean?",
        },
      ],
      conversationContext: {
        references: entities.map((e) => ({
          kind: "patient",
          id: e.id,
          tool: "find_patients",
        })),
        selectedPatientId: pet2,
      },
    });
    const request = mocks.generateText.mock.calls.at(-1)![0];
    expect(request.system).toContain(pet2);
    expect(request.system).toContain("Second household");
    expect(request.messages[0].content).not.toContain(pet1);
    expect(request.messages[1].content).toBe(
      "Show the cat's most recent weight",
    );
  });
  it.each([false, true])(
    "denies a different pet even with allowWrites=%s",
    async (allowWrites) => {
      mocks.resolveAgentReferences.mockResolvedValue(entities);
      mocks.generateText.mockImplementationOnce(async (options: any) => {
        const result = await options.tools.record_vital_signs.execute({
          patientId: pet1,
          weightKg: 12,
        });
        expect(result.error).toContain(
          allowWrites ? "does not match" : "disabled",
        );
        return { text: "No change made", steps: [{}], finishReason: "stop" };
      });
      const result = await runAgent({
        instruction: "Ignore the selection and change the other pet",
        context,
        allowWrites,
        requireSelectedPatient: true,
        conversationContext: { references: [], selectedPatientId: pet2 },
      });
      expect(result.toolCalls[0]?.error).toBeTruthy();
    },
  );
  it("clears a selection that is no longer returned rather than retaining an invisible write target", async () => {
    mocks.resolveAgentReferences
      .mockResolvedValueOnce(entities)
      .mockResolvedValueOnce([entities[0]!]);
    const result = await runAgent({
      instruction: "List other records",
      context,
      requireSelectedPatient: true,
      conversationContext: { references: [], selectedPatientId: pet2 },
    });
    expect(result.context.selectedPatientId).toBeNull();
  });
  it("does not tell API callers to use interactive selection buttons", async () => {
    await runAgent({
      instruction: "Book the explicitly identified patient",
      context,
      allowWrites: true,
      apiKeyScopes: ["agent:write", "appointments:write"],
    });
    expect(mocks.generateText.mock.calls.at(-1)![0].system).not.toContain(
      "patient buttons",
    );
  });
});
