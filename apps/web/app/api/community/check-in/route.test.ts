import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { communityCountries } from "@/lib/community/countries";
import { POST } from "./route";

const mocks = vi.hoisted(() => ({
  save: vi.fn(),
  limit: vi.fn(),
}));
vi.mock("@openpims/db/client", () => ({ db: {} }));
vi.mock("@/lib/community/checkins", async (original) => ({
  ...(await original<typeof import("@/lib/community/checkins")>()),
  saveCheckin: mocks.save,
}));
vi.mock("@/lib/rate-limit", async (original) => ({
  ...(await original<typeof import("@/lib/rate-limit")>()),
  rateLimit: mocks.limit,
}));

const input = {
  action: "submit",
  country: "DZ",
  activity: "building",
  code: randomUUID(),
};

function send(body: unknown, headers: Record<string, string> = {}) {
  return POST(
    new Request("https://app.openvpm.com/api/community/check-in", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-vercel-forwarded-for": "203.0.113.20",
        ...headers,
      },
      body: JSON.stringify(body),
    }),
  );
}

beforeEach(() => {
  vi.stubEnv("HOSTED_BILLING_ENABLED", "true");
  vi.stubEnv("NEXT_PUBLIC_DEMO_MODE", "false");
  vi.stubEnv("VERCEL", "1");
  mocks.limit.mockResolvedValue({ success: true });
  mocks.save.mockResolvedValue(true);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetAllMocks();
});

describe("community check-ins", () => {
  it("includes worldwide choices independent of Cloud signup", () => {
    const countries = communityCountries();
    expect(countries).toHaveLength(249);
    expect(countries.map((c) => c.name)).toEqual(
      expect.arrayContaining(["Ukraine", "Argentina", "Costa Rica", "Algeria"]),
    );
  });

  it("does not collect in the demo or on a self-host even if ping ingestion is enabled", async () => {
    vi.stubEnv("NEXT_PUBLIC_DEMO_MODE", "true");
    expect((await send(input)).status).toBe(404);
    vi.stubEnv("NEXT_PUBLIC_DEMO_MODE", "false");
    vi.stubEnv("HOSTED_BILLING_ENABLED", "false");
    vi.stubEnv("TELEMETRY_INGEST_ENABLED", "true");
    expect((await send(input)).status).toBe(404);
    expect(mocks.save).not.toHaveBeenCalled();
    expect(mocks.limit).not.toHaveBeenCalled();
  });

  it("keeps an omitted map choice private and raw addresses out of the limiter", async () => {
    const response = await send(input);
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toEqual({ ok: true });
    expect(mocks.save).toHaveBeenCalledWith(
      {},
      { ...input, mapConsent: false },
    );
    expect(mocks.limit.mock.calls[0]?.[0].key).toMatch(
      /^community:submit:[a-f0-9]{64}$/,
    );
    await send({ ...input, mapConsent: true });
    expect(mocks.save).toHaveBeenLastCalledWith(
      {},
      { ...input, mapConsent: true },
    );
  });

  it.each([
    { country: "ZZ" },
    { country: "EU" },
    { country: "USA" },
    { country: "" },
    { activity: "other" },
    { mapConsent: "true" },
    { code: "id" },
    { email: "test@example.test" },
    { patient: "Dog" },
    { practiceId: randomUUID() },
    { instanceId: randomUUID() },
    { action: "withdraw" },
  ])("rejects unexpected data %j", async (fields) => {
    expect((await send({ ...input, ...fields })).status).toBe(400);
    expect(mocks.save).not.toHaveBeenCalled();
  });

  it("bounds the body and rejects cross-site form posts", async () => {
    expect((await send(input, { "content-type": "text/plain" })).status).toBe(
      415,
    );
    expect((await send(input, { "sec-fetch-site": "cross-site" })).status).toBe(
      403,
    );
    expect((await send({ extra: "x".repeat(1024) })).status).toBe(413);
    expect(mocks.save).not.toHaveBeenCalled();
  });

  it("reserves a separate budget to remove answers without sending them again", async () => {
    mocks.limit.mockResolvedValueOnce({
      success: false,
      resetAt: new Date(Date.now() + 60000),
    });
    expect((await send(input)).status).toBe(429);
    expect(mocks.save).not.toHaveBeenCalled();
    const remove = { action: "withdraw", code: input.code };
    expect((await send(remove)).status).toBe(200);
    expect(mocks.limit.mock.calls[1]?.[0].key).toMatch(/^community:withdraw:/);
    expect(mocks.save).toHaveBeenCalledWith({}, remove);
    mocks.save.mockResolvedValue(false);
    expect((await send(remove)).status).toBe(404);
    expect((await send(input)).status).toBe(409);
  });
});
