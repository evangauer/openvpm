import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  billingEnforced: vi.fn(() => true),
  rateLimit: vi.fn(async () => ({ success: true, remaining: 10, resetAt: new Date() })),
}));

vi.mock("@/lib/billing/plans", () => ({ billingEnforced: mocks.billingEnforced }));
vi.mock("@/lib/rate-limit", () => ({ rateLimit: mocks.rateLimit }));

const { GET } = await import("./route");

const SESSION = "11111111-1111-4111-8111-111111111111";

function get(query: string, headers: Record<string, string> = {}) {
  return new Request(
    `https://app.openvpm.com/api/growth/clinic-lookup?${query}`,
    { headers: { "sec-fetch-site": "same-origin", ...headers } },
  );
}

function places(suggestions: unknown[]) {
  return new Response(JSON.stringify({ suggestions }), { status: 200 });
}

const maple = {
  placePrediction: {
    placeId: "place-1",
    structuredFormat: {
      mainText: { text: "Maple Grove Veterinary Clinic" },
      secondaryText: { text: "Elm Street, Maple Grove, MN, USA" },
    },
  },
};

const upstream = vi.fn<typeof fetch>();

beforeEach(() => {
  vi.stubEnv("GOOGLE_PLACES_API_KEY", "test-key");
  vi.stubGlobal("fetch", upstream);
  mocks.billingEnforced.mockReturnValue(true);
  upstream.mockImplementation(async () => places([maple]));
});
afterEach(() => {
  vi.clearAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

function sentBody(call = 0) {
  return JSON.parse(String(upstream.mock.calls[call]![1]!.body));
}

describe("GET /api/growth/clinic-lookup", () => {
  it("suggests veterinary practices matching the typed name", async () => {
    const response = await GET(get(`q=Maple+Gro&session=${SESSION}`));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      suggestions: [
        {
          id: "place-1",
          name: "Maple Grove Veterinary Clinic",
          detail: "Elm Street, Maple Grove, MN, USA",
        },
      ],
    });
    expect(upstream).toHaveBeenCalledTimes(1);
    expect(sentBody()).toEqual({
      input: "Maple Gro",
      includedPrimaryTypes: ["veterinary_care"],
      sessionToken: SESSION,
    });
    const headers = upstream.mock.calls[0]![1]!.headers as Record<string, string>;
    expect(headers["X-Goog-Api-Key"]).toBe("test-key");
  });

  it("widens to any business when no veterinary practice matches", async () => {
    upstream
      .mockImplementationOnce(async () => new Response("{}", { status: 200 }))
      .mockImplementationOnce(async () => places([maple]));
    const response = await GET(get("q=Maple+Gro"));
    expect((await response.json()).suggestions).toHaveLength(1);
    expect(sentBody(1).includedPrimaryTypes).toEqual(["establishment"]);
  });

  it("looks near the visitor when the edge reports where they are", async () => {
    await GET(
      get("q=Maple+Gro", {
        "x-vercel-ip-latitude": "45.07",
        "x-vercel-ip-longitude": "-93.45",
      }),
    );
    expect(sentBody().locationBias).toEqual({
      circle: { center: { latitude: 45.07, longitude: -93.45 }, radius: 50000 },
    });
  });

  it("offers at most five suggestions and skips incomplete ones", async () => {
    upstream.mockImplementation(async () =>
      places([
        { queryPrediction: { text: { text: "maple" } } },
        { placePrediction: { placeId: "no-name" } },
        ...Array.from({ length: 8 }, (_, i) => ({
          placePrediction: {
            placeId: `place-${i}`,
            structuredFormat: { mainText: { text: `Clinic ${i}` } },
          },
        })),
      ]),
    );
    const { suggestions } = await (await GET(get("q=Clinic"))).json();
    expect(suggestions).toHaveLength(5);
    expect(suggestions[0]).toEqual({ id: "place-0", name: "Clinic 0", detail: "" });
  });

  it("is off without a key, and on self-hosted deployments", async () => {
    vi.stubEnv("GOOGLE_PLACES_API_KEY", "");
    expect((await GET(get("q=Maple+Gro"))).status).toBe(404);
    vi.stubEnv("GOOGLE_PLACES_API_KEY", "test-key");
    mocks.billingEnforced.mockReturnValue(false);
    expect((await GET(get("q=Maple+Gro"))).status).toBe(404);
    expect(upstream).not.toHaveBeenCalled();
  });

  it("refuses other sites, short names, and visitors over the limit", async () => {
    expect(
      (await GET(get("q=Maple+Gro", { "sec-fetch-site": "cross-site" }))).status,
    ).toBe(403);
    expect((await GET(get("q=Ma"))).status).toBe(400);
    mocks.rateLimit.mockResolvedValueOnce({
      success: false,
      remaining: 0,
      resetAt: new Date(),
    });
    expect((await GET(get("q=Maple+Gro"))).status).toBe(429);
    expect(upstream).not.toHaveBeenCalled();
  });

  it("stops looking when the limiter is unavailable", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    mocks.rateLimit.mockRejectedValueOnce(new Error("db down"));
    expect((await GET(get("q=Maple+Gro"))).status).toBe(503);
    expect(upstream).not.toHaveBeenCalled();
  });

  it("offers nothing when the lookup fails, without leaking the key", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    upstream.mockImplementation(async () => new Response("denied", { status: 403 }));
    const response = await GET(get("q=Maple+Gro"));
    expect(response.status).toBe(502);
    expect(await response.json()).toEqual({ suggestions: [] });
    expect(JSON.stringify(logged.mock.calls)).not.toContain("test-key");
  });
});
