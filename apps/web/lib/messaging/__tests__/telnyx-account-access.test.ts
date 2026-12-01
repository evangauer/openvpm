import { afterEach, describe, expect, it, vi } from "vitest";
import { checkTelnyxAccountAccess } from "../telnyx-account-access";
import { TELNYX_API_TIMEOUT_MS } from "../telnyx-http";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("Telnyx account access", () => {
  it("skips the provider when the deployment has no key", async () => {
    vi.stubEnv("TELNYX_API_KEY", "");
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    await expect(checkTelnyxAccountAccess()).resolves.toBe("missing_key");
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each([
    [200, "application/json; charset=utf-8", "connected"],
    [200, "text/html", "provider_error"],
    [401, "application/json", "invalid_key"],
    [403, "application/json", "permission_denied"],
    [429, "application/json", "rate_limited"],
    [503, "application/json", "provider_error"],
  ])(
    "reports %s (%s) without returning provider data",
    async (status, contentType, expected) => {
      vi.stubEnv("TELNYX_API_KEY", "test-credential");
      const response = new Response("private provider content", {
        status: Number(status),
        headers: { "Content-Type": String(contentType) },
      });
      const fetch = vi.fn().mockResolvedValue(response);
      vi.stubGlobal("fetch", fetch);
      await expect(checkTelnyxAccountAccess()).resolves.toBe(expected);
      expect(fetch).toHaveBeenCalledExactlyOnceWith(
        "https://api.telnyx.com/v2/phone_numbers?page%5Bsize%5D=1",
        expect.objectContaining({
          method: "GET",
          headers: expect.objectContaining({
            Authorization: "Bearer test-credential",
          }),
          cache: "no-store",
          redirect: "error",
        }),
      );
    },
  );

  it("bounds a stalled request without exposing the network error", async () => {
    vi.useFakeTimers();
    vi.stubEnv("TELNYX_API_KEY", "test-credential");
    vi.stubGlobal(
      "fetch",
      (_url: string, init: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init.signal!.addEventListener("abort", () =>
            reject(new Error("private network detail")),
          );
        }),
    );
    const result = checkTelnyxAccountAccess();
    await vi.advanceTimersByTimeAsync(TELNYX_API_TIMEOUT_MS);
    await expect(result).resolves.toBe("unreachable");
  });
});
