import { EventEmitter } from "node:events";
import type { LookupAddress } from "node:dns";
import type { RequestOptions } from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import { canEnableWebhook, postWebhook } from "../webhook-delivery";

const mocks = vi.hoisted(() => ({
  lookup: vi.fn(),
  http: vi.fn(),
  https: vi.fn(),
}));
vi.mock("node:dns", () => ({ lookup: mocks.lookup }));
vi.mock("node:http", () => ({ request: mocks.http }));
vi.mock("node:https", () => ({ request: mocks.https }));

const url = "https://hooks.example.com:8443/incoming";
const ipv4 = { address: "8.8.8.8", family: 4 };
const ipv6 = { address: "2606:4700:4700::1111", family: 6 };
const post = (target = url) =>
  postWebhook(
    target,
    { "X-Webhook-Event": "test" },
    "café",
    new AbortController().signal,
  );

// Simulate Node's socket lookup and response without making any connections.
function socket(statusCode: number, all = true) {
  const connect = vi.fn();
  const destroy = vi.fn();
  const request = (
    _url: URL,
    opts: RequestOptions,
    respond: (res: unknown) => void,
  ) => {
    const req = new EventEmitter();
    return Object.assign(req, {
      end: () => {
        opts.lookup!(_url.hostname, { all }, (error, result, family) => {
          if (error) return req.emit("error", error);
          connect(result, family);
          respond({ statusCode, destroy });
        });
      },
    });
  };
  mocks.http.mockImplementation(request);
  mocks.https.mockImplementation(request);
  return { connect, destroy };
}

function resolveWith(answers: LookupAddress[], error: Error | null = null) {
  mocks.lookup.mockImplementationOnce((_host, _opts, callback) =>
    callback(error, answers),
  );
}

afterEach(() => {
  vi.useRealTimers();
  vi.resetAllMocks();
});

describe("webhook setup", () => {
  it("checks the whole answer without sending a request or caching approval", async () => {
    resolveWith([ipv4, { address: "fd00::1", family: 6 }]);
    await expect(canEnableWebhook(url)).resolves.toBe(false);
    resolveWith([ipv4, ipv6]);
    await expect(canEnableWebhook(url)).resolves.toBe(true);
    expect(mocks.https).not.toHaveBeenCalled();
    expect(mocks.http).not.toHaveBeenCalled();
    const { connect } = socket(204);
    resolveWith([{ address: "10.0.0.4", family: 4 }]);
    await expect(post()).rejects.toThrow();
    expect(connect).not.toHaveBeenCalled();
  });

  it("validates IP literals without a resolver", async () => {
    await expect(canEnableWebhook("https://8.8.8.8")).resolves.toBe(true);
    await expect(
      canEnableWebhook("https://[2606:4700:4700::1111]/"),
    ).resolves.toBe(true);
    await expect(canEnableWebhook("https://[::1]/")).resolves.toBe(false);
    expect(mocks.lookup).not.toHaveBeenCalled();
  });

  it("declines failed and stalled lookups without waiting indefinitely", async () => {
    vi.useFakeTimers();
    resolveWith([], new Error("resolution failed"));
    await expect(canEnableWebhook(url)).resolves.toBe(false);
    expect(vi.getTimerCount()).toBe(0);
    const pending = canEnableWebhook(url);
    await vi.advanceTimersByTimeAsync(2500);
    await expect(pending).resolves.toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("outbound webhook transport", () => {
  it("uses the checked answers with the original HTTPS host and no shared socket", async () => {
    const { connect, destroy } = socket(204);
    resolveWith([ipv4, ipv6]);
    await post();
    expect(mocks.lookup).toHaveBeenCalledExactlyOnceWith(
      "hooks.example.com",
      { all: true },
      expect.any(Function),
    );
    expect(connect).toHaveBeenCalledExactlyOnceWith([ipv4, ipv6], undefined);
    const [target, options] = mocks.https.mock.calls[0]!;
    expect(target.href).toBe(url);
    expect(options).toMatchObject({
      method: "POST",
      agent: false,
      headers: { "Content-Length": 5, "X-Webhook-Event": "test" },
      signal: expect.any(AbortSignal),
    });
    expect(destroy).toHaveBeenCalledOnce();
  });

  it("rechecks every delivery and rejects a changed address", async () => {
    const { connect } = socket(200, false);
    resolveWith([ipv4]);
    resolveWith([{ address: "10.0.0.5", family: 4 }]);
    await post("http://example.com/hook");
    await expect(post("http://example.com/hook")).rejects.toThrow();
    expect(connect).toHaveBeenCalledExactlyOnceWith(ipv4.address, 4);
  });

  it("rejects empty, failed, invalid and mixed DNS answers before connecting", async () => {
    const { connect } = socket(200);
    resolveWith([]);
    resolveWith([], new Error("lookup failed"));
    resolveWith([{ address: "invalid", family: 4 }]);
    resolveWith([ipv4, { address: "fd00::1", family: 6 }]);
    resolveWith([{ address: "192.168.2.1", family: 4 }, ipv6]);
    for (let i = 0; i < 5; i++) await expect(post()).rejects.toThrow();
    expect(connect).not.toHaveBeenCalled();
  });

  it("rejects stale local IPs before creating a request", async () => {
    await expect(post("https://127.0.0.1/hook")).rejects.toThrow();
    expect(mocks.https).not.toHaveBeenCalled();
  });

  it.each([301, 302, 307, 308, 500])(
    "never follows or accepts HTTP %i",
    async (code) => {
      const { destroy } = socket(code);
      resolveWith([ipv4]);
      await expect(post()).rejects.toThrow();
      expect(mocks.https).toHaveBeenCalledOnce();
      expect(mocks.http).not.toHaveBeenCalled();
      expect(destroy).toHaveBeenCalledOnce();
    },
  );
});
