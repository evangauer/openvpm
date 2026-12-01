import { afterEach, describe, expect, it, vi } from "vitest";
import { telnyxProvider } from "../telnyx";
import { TELNYX_API_TIMEOUT_MS } from "../telnyx-http";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("telnyxProvider", () => {
  it("treats a blank API key as unconfigured", async () => {
    vi.stubEnv("TELNYX_API_KEY", "   ");
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    expect(telnyxProvider.isConfigured()).toBe(false);
    await expect(
      telnyxProvider.send({
        to: "+15555550199",
        body: "Reminder",
        sender: { messagingServiceId: "mp-1" },
      }),
    ).resolves.toEqual({
      status: "definite_failure",
      error: "Telnyx is not configured (TELNYX_API_KEY missing).",
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([
    {
      name: "number pool",
      sender: { messagingServiceId: " mp-1 " },
      expected: { messaging_profile_id: "mp-1" },
    },
    {
      name: "registered location number",
      sender: { messagingServiceId: " mp-1 ", from: " +15555550100 " },
      expected: { from: "+15555550100" },
    },
    {
      name: "standalone number",
      sender: { from: "+15555550101" },
      expected: { from: "+15555550101" },
    },
  ])(
    "sends from the $name with profile delivery callbacks",
    async ({ sender, expected }) => {
      vi.stubEnv("TELNYX_API_KEY", " KEY123 ");
      const fetchMock = vi.fn(
        async () =>
          new Response(JSON.stringify({ data: { id: "msg-1" } }), {
            headers: { "Content-Type": "application/json" },
          }),
      );
      vi.stubGlobal("fetch", fetchMock);

      await expect(
        telnyxProvider.send({
          to: "+15555550199",
          body: "Reminder",
          sender,
        }),
      ).resolves.toEqual({ status: "accepted", id: "msg-1" });

      expect(fetchMock).toHaveBeenCalledWith(
        "https://api.telnyx.com/v2/messages",
        expect.objectContaining({
          method: "POST",
          headers: {
            Authorization: "Bearer KEY123",
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            to: "+15555550199",
            text: "Reminder",
            use_profile_webhooks: true,
            ...expected,
          }),
          signal: expect.any(AbortSignal),
        }),
      );
    },
  );

  it("aborts hung sends and reports the provider error", async () => {
    vi.useFakeTimers();
    vi.stubEnv("TELNYX_API_KEY", "KEY123");
    vi.stubGlobal(
      "fetch",
      vi.fn(
        (_url: string, init?: RequestInit) =>
          new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => {
              reject(new Error("aborted"));
            });
          }),
      ),
    );

    const result = telnyxProvider.send({
      to: "+15555550199",
      body: "Reminder",
      sender: { from: "+15555550100" },
    });
    await vi.advanceTimersByTimeAsync(TELNYX_API_TIMEOUT_MS);

    await expect(result).resolves.toEqual({
      status: "outcome_unknown",
      error: "Telnyx send outcome is unknown after a network error.",
    });
  });

  it.each([408, 429, 500, 503])(
    "treats HTTP %s as outcome unknown",
    async (status) => {
      vi.stubEnv("TELNYX_API_KEY", "KEY123");
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => new Response("transient", { status })),
      );

      await expect(
        telnyxProvider.send({
          to: "+15555550199",
          body: "Reminder",
          sender: { from: "+15555550100" },
        }),
      ).resolves.toMatchObject({ status: "outcome_unknown" });
    },
  );

  it("treats a non-transient 4xx rejection as definite failure", async () => {
    vi.stubEnv("TELNYX_API_KEY", "KEY123");
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("invalid destination", { status: 400 })),
    );

    await expect(
      telnyxProvider.send({
        to: "+15555550199",
        body: "Reminder",
        sender: { from: "+15555550100" },
      }),
    ).resolves.toMatchObject({ status: "definite_failure" });
  });

  it("never returns raw provider response details to the durable send ledger", async () => {
    vi.stubEnv("TELNYX_API_KEY", "KEY123");
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              errors: [
                {
                  code: "40000",
                  title: "Invalid destination",
                  detail:
                    "Phone +15555550199 profile 3fa85f64-5717-4562-b3fc-2c963f66afa6",
                },
              ],
            }),
            { status: 400 },
          ),
      ),
    );

    const result = await telnyxProvider.send({
      to: "+15555550199",
      body: "Reminder",
      sender: { from: "+15555550100" },
    });

    expect(result).toEqual({
      status: "definite_failure",
      error:
        "Telnyx send request failed (400): code 40000: Invalid destination",
    });
    expect(result.status !== "accepted" && result.error).not.toContain(
      "555555",
    );
  });

  it("treats 2xx without a provider id as outcome unknown", async () => {
    vi.stubEnv("TELNYX_API_KEY", "KEY123");
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(JSON.stringify({ data: {} }), {
            headers: { "Content-Type": "application/json" },
          }),
      ),
    );

    await expect(
      telnyxProvider.send({
        to: "+15555550199",
        body: "Reminder",
        sender: { from: "+15555550100" },
      }),
    ).resolves.toMatchObject({ status: "outcome_unknown" });
  });
});
