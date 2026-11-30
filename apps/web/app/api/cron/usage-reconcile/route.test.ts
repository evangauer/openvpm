import { afterEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  alertOps: vi.fn(async () => undefined),
  cronAuthError: vi.fn((): Response | null => null),
  reconcileUnmeteredUsage: vi.fn(async () => ({
    attempted: 2,
    metered: 2,
    skipped: 0,
  })),
  reportCronHeartbeat: vi.fn(async () => undefined),
  syncSubscriptionsMissingOverage: vi.fn(async () => ({ attempted: 0, synced: 0 })),
}));

vi.mock("@/lib/billing/subscription-sync", () => ({
  syncSubscriptionsMissingOverage: mocks.syncSubscriptionsMissingOverage,
}));

vi.mock("@/lib/alerts", () => ({
  alertOps: mocks.alertOps,
}));

vi.mock("@/lib/billing/usage", () => ({
  reconcileUnmeteredUsage: mocks.reconcileUnmeteredUsage,
}));

vi.mock("@/lib/cron-auth", () => ({
  cronAuthError: mocks.cronAuthError,
}));

vi.mock("@/lib/cron-heartbeat", () => ({
  reportCronHeartbeat: mocks.reportCronHeartbeat,
}));

const { GET } = await import("./route");

afterEach(() => {
  vi.clearAllMocks();
  mocks.cronAuthError.mockReturnValue(null);
  mocks.reconcileUnmeteredUsage.mockResolvedValue({
    attempted: 2,
    metered: 2,
    skipped: 0,
  });
});

describe("usage reconciliation cron", () => {
  it("requires cron authorization before touching usage records", async () => {
    mocks.cronAuthError.mockReturnValueOnce(
      new Response(JSON.stringify({ error: "Unauthorized" }), {
        status: 401,
        headers: { "content-type": "application/json" },
      })
    );

    const response = await GET(
      new Request("https://openvpm.test/api/cron/usage-reconcile")
    );

    expect(response.status).toBe(401);
    expect(mocks.reconcileUnmeteredUsage).not.toHaveBeenCalled();
    expect(mocks.reportCronHeartbeat).not.toHaveBeenCalled();
    expect(mocks.alertOps).not.toHaveBeenCalled();
  });

  it("reconciles a bounded batch and reports ok heartbeat metrics", async () => {
    const response = await GET(
      new Request("https://openvpm.test/api/cron/usage-reconcile")
    );

    await expect(response.json()).resolves.toEqual({
      attempted: 2,
      metered: 2,
      skipped: 0,
      failed: 0,
    });
    expect(mocks.reconcileUnmeteredUsage).toHaveBeenCalledWith({ limit: 250 });
    expect(mocks.reportCronHeartbeat).toHaveBeenCalledWith({
      job: "usage-reconcile",
      status: "ok",
      detail: "2 of 2 usage records metered",
      metrics: {
        attempted: 2,
        metered: 2,
        skipped: 0,
        failed: 0,
      },
    });
    expect(mocks.alertOps).not.toHaveBeenCalled();
  });

  it("reports degraded heartbeat and alerts when only part of the batch meters", async () => {
    mocks.reconcileUnmeteredUsage.mockResolvedValueOnce({
      attempted: 5,
      metered: 3,
      skipped: 0,
    });

    const response = await GET(
      new Request("https://openvpm.test/api/cron/usage-reconcile")
    );

    await expect(response.json()).resolves.toEqual({
      attempted: 5,
      metered: 3,
      skipped: 0,
      failed: 2,
    });
    expect(mocks.alertOps).toHaveBeenCalledWith(
      "Usage reconciliation incomplete",
      "2 of 5 usage records were not metered."
    );
    expect(mocks.reportCronHeartbeat).toHaveBeenCalledWith({
      job: "usage-reconcile",
      status: "degraded",
      detail: "3 of 5 usage records metered",
      metrics: {
        attempted: 5,
        metered: 3,
        skipped: 0,
        failed: 2,
      },
    });
  });

  it("treats no-customer usage rows as skipped instead of failed", async () => {
    mocks.reconcileUnmeteredUsage.mockResolvedValueOnce({
      attempted: 5,
      metered: 3,
      skipped: 2,
    });

    const response = await GET(
      new Request("https://openvpm.test/api/cron/usage-reconcile")
    );

    await expect(response.json()).resolves.toEqual({
      attempted: 5,
      metered: 3,
      skipped: 2,
      failed: 0,
    });
    expect(mocks.alertOps).not.toHaveBeenCalled();
    expect(mocks.reportCronHeartbeat).toHaveBeenCalledWith({
      job: "usage-reconcile",
      status: "ok",
      detail: "3 of 5 usage records metered; 2 skipped",
      metrics: {
        attempted: 5,
        metered: 3,
        skipped: 2,
        failed: 0,
      },
    });
  });

  it("alerts and reports failed heartbeat when reconciliation crashes", async () => {
    mocks.reconcileUnmeteredUsage.mockRejectedValueOnce(
      new Error("stripe unavailable")
    );

    const response = await GET(
      new Request("https://openvpm.test/api/cron/usage-reconcile")
    );

    expect(response.status).toBe(500);
    await expect(response.json()).resolves.toEqual({
      error: "Internal server error",
    });
    expect(mocks.alertOps).toHaveBeenCalledWith(
      "Usage reconciliation failed",
      "stripe unavailable"
    );
    expect(mocks.reportCronHeartbeat).toHaveBeenCalledWith({
      job: "usage-reconcile",
      status: "failed",
      detail: "stripe unavailable",
    });
  });

  it("reports text usage rows it recovered alongside metering", async () => {
    mocks.reconcileUnmeteredUsage.mockResolvedValueOnce({
      attempted: 1,
      metered: 1,
      skipped: 0,
      smsRecovered: 3,
    } as never);

    const response = await GET(
      new Request("https://openvpm.test/api/cron/usage-reconcile")
    );

    await expect(response.json()).resolves.toMatchObject({ smsRecovered: 3, failed: 0 });
    expect(mocks.reportCronHeartbeat).toHaveBeenCalledWith(
      expect.objectContaining({
        status: "ok",
        detail:
          "1 of 1 usage records metered; 3 missing text usage row(s) recovered",
      }),
    );
  });

  it("attaches overage prices to existing subscriptions before sending overage", async () => {
    mocks.syncSubscriptionsMissingOverage.mockResolvedValueOnce({
      attempted: 3,
      synced: 2,
    });
    await GET(new Request("https://openvpm.test/api/cron/usage-reconcile"));
    expect(
      mocks.syncSubscriptionsMissingOverage.mock.invocationCallOrder[0],
    ).toBeLessThan(mocks.reconcileUnmeteredUsage.mock.invocationCallOrder[0]!);
    expect(mocks.reportCronHeartbeat).toHaveBeenCalledWith(
      expect.objectContaining({
        detail: expect.stringContaining(
          "overage prices attached to 2 of 3 subscription(s)",
        ),
      }),
    );
  });

  it("still sends overage when the subscription step fails", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    mocks.syncSubscriptionsMissingOverage.mockRejectedValueOnce(new Error("stripe down"));
    const response = await GET(
      new Request("https://openvpm.test/api/cron/usage-reconcile"),
    );
    expect(response.status).toBe(200);
    expect(mocks.reconcileUnmeteredUsage).toHaveBeenCalled();
    consoleError.mockRestore();
  });
});
