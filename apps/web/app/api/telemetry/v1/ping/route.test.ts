import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  recordTelemetryPing: vi.fn(async () => undefined),
  rateLimit: vi.fn(async () => ({
    success: true,
    remaining: 3,
    resetAt: new Date("2026-11-30T00:00:00Z"),
  })),
}));

vi.mock("@openpims/db/client", () => ({ db: {} }));
vi.mock("@/lib/telemetry/ingest", () => ({
  recordTelemetryPing: mocks.recordTelemetryPing,
}));
vi.mock("@/lib/rate-limit", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/rate-limit")>();
  return { ...actual, rateLimit: mocks.rateLimit };
});

const { POST } = await import("./route");
const { buildTelemetryPayload, TELEMETRY_MODULES } = await import(
  "@/lib/telemetry/payload"
);

const SENDER_IP = "203.0.113.77";
const ping = buildTelemetryPayload({
  instanceId: "6f1c2b3a-4d5e-4f60-8a7b-9c0d1e2f3a4b",
  appVersion: "0.1.0",
  appCommit: null,
  nodeVersion: "24.22.1",
  country: "IE",
  counts: {
    practices: 1,
    locations: 1,
    staffUsers: 4,
    activeUsers30d: 3,
    patients: 300,
    appointments30d: 40,
  },
  modules: Object.fromEntries(
    TELEMETRY_MODULES.map(({ key }) => [key, key === "invoicing"]),
  ) as never,
});

function request(body: unknown, contentType = "application/json") {
  return new Request("https://app.openvpm.com/api/telemetry/v1/ping", {
    method: "POST",
    headers: {
      "content-type": contentType,
      "x-forwarded-for": SENDER_IP,
    },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

beforeEach(() => {
  vi.stubEnv("HOSTED_BILLING_ENABLED", "true");
  vi.stubEnv("TELEMETRY_INGEST_ENABLED", "");
  vi.stubEnv("NEXTAUTH_SECRET", "s".repeat(48));
});

afterEach(() => {
  vi.clearAllMocks();
  vi.unstubAllEnvs();
});

describe("POST /api/telemetry/v1/ping", () => {
  it("records a valid ping without keeping the sender's address", async () => {
    const response = await POST(request(ping));
    expect(response.status).toBe(202);
    expect(mocks.recordTelemetryPing).toHaveBeenCalledWith({}, ping);
    const keys = mocks.rateLimit.mock.calls.map(
      (call) => (call as unknown as [{ key: string }])[0].key,
    );
    expect(keys).toHaveLength(2);
    expect(keys[0]).toMatch(/^telemetry-ping:sender:[0-9a-f]{32}$/);
    expect(keys[1]).toBe(`telemetry-ping:instance:${ping.instanceId}`);
    expect(keys.join(" ")).not.toContain(SENDER_IP);
  });

  it("is not served by a self-hosted installation unless enabled", async () => {
    vi.stubEnv("HOSTED_BILLING_ENABLED", "");
    expect((await POST(request(ping))).status).toBe(404);
    vi.stubEnv("TELEMETRY_INGEST_ENABLED", "true");
    expect((await POST(request(ping))).status).toBe(202);
  });

  it("requires JSON and rejects anything outside the documented shape", async () => {
    expect((await POST(request(ping, "text/plain"))).status).toBe(415);
    expect((await POST(request("{not json"))).status).toBe(400);
    expect(
      (await POST(request({ ...ping, clinicName: "Riverside Vets" }))).status,
    ).toBe(400);
    expect(
      (
        await POST(
          request({ ...ping, counts: { ...ping.counts, patients: 300 } }),
        )
      ).status,
    ).toBe(400);
    expect(mocks.recordTelemetryPing).not.toHaveBeenCalled();
  });

  it("limits how often one installation can report", async () => {
    mocks.rateLimit
      .mockResolvedValueOnce({
        success: true,
        remaining: 29,
        resetAt: new Date("2026-11-29T11:00:00Z"),
      })
      .mockResolvedValueOnce({
        success: false,
        remaining: 0,
        resetAt: new Date("2026-11-30T00:00:00Z"),
      });
    const response = await POST(request(ping));
    expect(response.status).toBe(429);
    expect(mocks.recordTelemetryPing).not.toHaveBeenCalled();
  });
});
