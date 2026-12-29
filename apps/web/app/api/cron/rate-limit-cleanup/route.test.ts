import { afterEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  alertOps: vi.fn(async () => undefined),
  cleanupExpiredRateLimitBuckets: vi.fn(async () => ({
    deleted: 3,
    cutoff: new Date("2026-06-28T04:30:00Z"),
  })),
  cronAuthError: vi.fn(() => null),
  purgeAbandonedFormUploads: vi.fn(async () => ({ deleted: 0, more: false })),
  purgeStaleScribeTranscripts: vi.fn(async () => 0),
  reportCronHeartbeat: vi.fn(async () => undefined),
}));

vi.mock("@/lib/tenant-db", () => ({
  withSystem: async (_db: unknown, run: (tx: unknown) => unknown) => run({}),
}));

vi.mock("@/lib/forms/uploads", () => ({
  purgeAbandonedFormUploads: mocks.purgeAbandonedFormUploads,
}));

vi.mock("@/lib/scribe/visit-store", () => ({
  purgeStaleScribeTranscripts: mocks.purgeStaleScribeTranscripts,
}));

vi.mock("@/lib/rate-limit", () => ({
  cleanupExpiredRateLimitBuckets: mocks.cleanupExpiredRateLimitBuckets,
}));

vi.mock("@/lib/cron-auth", () => ({
  cronAuthError: mocks.cronAuthError,
}));

vi.mock("@/lib/cron-heartbeat", () => ({
  reportCronHeartbeat: mocks.reportCronHeartbeat,
}));

vi.mock("@/lib/alerts", () => ({
  alertOps: mocks.alertOps,
}));

const { GET } = await import("./route");

afterEach(() => {
  vi.clearAllMocks();
  mocks.cleanupExpiredRateLimitBuckets.mockResolvedValue({
    deleted: 3,
    cutoff: new Date("2026-06-28T04:30:00Z"),
  });
});

describe("rate-limit cleanup cron", () => {
  it("requires cron authorization before deleting buckets", async () => {
    mocks.cronAuthError.mockReturnValueOnce(
      new Response(JSON.stringify({ error: "Unauthorized" }), {
        status: 401,
        headers: { "content-type": "application/json" },
      }) as never
    );

    const response = await GET(
      new Request("https://openvpm.test/api/cron/rate-limit-cleanup")
    );

    expect(response.status).toBe(401);
    expect(mocks.cleanupExpiredRateLimitBuckets).not.toHaveBeenCalled();
    expect(mocks.reportCronHeartbeat).not.toHaveBeenCalled();
  });

  it("deletes expired buckets and reports heartbeat metrics", async () => {
    const response = await GET(
      new Request("https://openvpm.test/api/cron/rate-limit-cleanup")
    );

    await expect(response.json()).resolves.toEqual({
      deleted: 3,
      cutoff: "2026-06-28T04:30:00.000Z",
    });
    expect(mocks.cleanupExpiredRateLimitBuckets).toHaveBeenCalledTimes(1);
    expect(mocks.reportCronHeartbeat).toHaveBeenCalledWith({
      job: "rate-limit-cleanup",
      status: "ok",
      detail: "3 expired rate-limit buckets deleted",
      metrics: {
        deleted: 3,
        scribeTranscriptsDeleted: 0,
        formUploadsDeleted: 0,
      },
    });
  });

  it("deletes abandoned form files until none are left", async () => {
    mocks.purgeAbandonedFormUploads
      .mockResolvedValueOnce({ deleted: 500, more: true })
      .mockResolvedValueOnce({ deleted: 500, more: true })
      .mockResolvedValueOnce({ deleted: 20, more: false });

    await GET(new Request("https://openvpm.test/api/cron/rate-limit-cleanup"));

    expect(mocks.reportCronHeartbeat).toHaveBeenCalledWith(
      expect.objectContaining({
        metrics: expect.objectContaining({ formUploadsDeleted: 1020 }),
      }),
    );
  });

  it("stops deleting form files when its time is up", async () => {
    vi.useFakeTimers();
    mocks.purgeAbandonedFormUploads.mockImplementation(async () => {
      vi.advanceTimersByTime(20_000);
      return { deleted: 500, more: true };
    });
    try {
      await GET(
        new Request("https://openvpm.test/api/cron/rate-limit-cleanup"),
      );
      expect(mocks.purgeAbandonedFormUploads).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
      mocks.purgeAbandonedFormUploads.mockResolvedValue({
        deleted: 0,
        more: false,
      });
    }
  });

  it("alerts and reports failed heartbeat when cleanup crashes", async () => {
    mocks.cleanupExpiredRateLimitBuckets.mockRejectedValueOnce(
      new Error("database unavailable")
    );

    const response = await GET(
      new Request("https://openvpm.test/api/cron/rate-limit-cleanup")
    );

    expect(response.status).toBe(500);
    await expect(response.json()).resolves.toEqual({
      error: "Internal server error",
    });
    expect(mocks.alertOps).toHaveBeenCalledWith(
      "Rate-limit cleanup failed",
      "database unavailable"
    );
    expect(mocks.reportCronHeartbeat).toHaveBeenCalledWith({
      job: "rate-limit-cleanup",
      status: "failed",
      detail: "database unavailable",
    });
  });
});
