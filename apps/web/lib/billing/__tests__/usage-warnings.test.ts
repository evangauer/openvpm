import { afterEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  sendLifecycleEmail: vi.fn(async (_opts: Record<string, unknown>) => ({
    sent: true,
    deduped: false,
  })),
  sendUsageWarningEmail: vi.fn(async () => ({ success: true })),
  rows: [] as unknown[][],
}));

vi.mock("@openpims/db/client", () => ({ db: {} }));
vi.mock("@/lib/email-lifecycle", () => ({ sendLifecycleEmail: mocks.sendLifecycleEmail }));
vi.mock("@/lib/email", () => ({ sendUsageWarningEmail: mocks.sendUsageWarningEmail }));
vi.mock("@/lib/tenant-db", () => ({
  withSystem: async (_db: unknown, fn: (tx: unknown) => unknown) => {
    const select = () => {
      const result = mocks.rows.shift() ?? [];
      const builder: Record<string, unknown> = {};
      builder.from = () => builder;
      builder.where = () => builder;
      builder.limit = () => builder;
      builder.then = (resolve: (value: unknown[]) => unknown) =>
        Promise.resolve(result).then(resolve);
      return builder;
    };
    return fn({ select });
  },
}));

const {
  sendUsageWarnings,
  usageBannerMessage,
  usageWarningContent,
  usageWarningCrossed,
} = await import("../usage-warnings");

afterEach(() => {
  vi.clearAllMocks();
  mocks.rows.length = 0;
});

const PERIOD = {
  start: new Date("2026-11-03T15:00:00Z"),
  end: new Date("2026-12-03T15:00:00Z"),
};

describe("usage warning thresholds", () => {
  it("fires once at 80% and once at 100%", () => {
    expect(usageWarningCrossed(239, 240, 300)).toBe(80);
    expect(usageWarningCrossed(240, 241, 300)).toBe(0);
    expect(usageWarningCrossed(299, 300, 300)).toBe(100);
    expect(usageWarningCrossed(300, 301, 300)).toBe(0);
    // One large event crossing both sends only the 100% warning.
    expect(usageWarningCrossed(230, 310, 300)).toBe(100);
    expect(usageWarningCrossed(0, 5, 0)).toBe(0);
    expect(usageWarningCrossed(0, 5, null)).toBe(0);
  });
});

describe("warning wording", () => {
  it("tells a paying clinic nothing stops and what overage costs", () => {
    const content = usageWarningContent({
      practiceName: "Example Vet",
      unit: "ai_action",
      level: 100,
      used: 600,
      limit: 600,
      trial: false,
      periodEnd: PERIOD.end,
      timeZone: "UTC",
    });
    expect(content.subject).toBe("Example Vet has used all its included AI actions this period");
    expect(content.paragraphs.join(" ")).toContain("Each additional AI action is $0.08");
    expect(content.paragraphs.join(" ")).toContain("until December 3");
  });

  it("tells a trial when the cap pauses usage", () => {
    const content = usageWarningContent({
      practiceName: "Example Vet",
      unit: "scribe_minute",
      level: 80,
      used: 240,
      limit: 300,
      trial: true,
      periodEnd: new Date("2026-11-17T05:00:00Z"),
      timeZone: "America/New_York",
    });
    expect(content.paragraphs.join(" ")).toContain(
      "Scribe minutes pause until your paid plan starts on November 17",
    );
    expect(
      usageBannerMessage({
        unit: "scribe_minute",
        level: 100,
        used: 300,
        limit: 300,
        trial: true,
        periodEnd: new Date("2026-11-17T05:00:00Z"),
      }),
    ).toBe(
      "All 300 Scribe minutes in your free trial are used. More are available when your paid plan starts on November 17.",
    );
  });
});

describe("sendUsageWarnings", () => {
  it("emails each clinic admin once per unit, period and threshold", async () => {
    mocks.rows.push(
      [{ name: "Example Vet", timezone: "UTC" }],
      [
        { id: "admin-1", email: " Owner@Example.invalid " },
        { id: "admin-2", email: "manager@example.invalid" },
      ],
    );
    await sendUsageWarnings({
      practiceId: "practice-1",
      unit: "text_segment",
      level: 80,
      used: 800,
      limit: 1000,
      trial: false,
      period: PERIOD,
    });
    expect(mocks.sendLifecycleEmail).toHaveBeenCalledTimes(2);
    expect(mocks.sendLifecycleEmail).toHaveBeenCalledWith(
      expect.objectContaining({
        practiceId: "practice-1",
        to: "owner@example.invalid",
        emailType: "usage_warning",
        category: "transactional",
        dedupeKey:
          "usage-warning:practice-1:text_segment:2026-11-03T15:00:00.000Z:80:admin-1",
      }),
    );
  });

  it("never throws into the usage it reports", async () => {
    mocks.sendLifecycleEmail.mockRejectedValueOnce(new Error("mail down"));
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    mocks.rows.push([{ name: "Example Vet", timezone: "UTC" }], [{ id: "a", email: "a@example.invalid" }]);
    await expect(
      sendUsageWarnings({
        practiceId: "practice-1",
        unit: "ai_action",
        level: 100,
        used: 300,
        limit: 300,
        trial: false,
        period: PERIOD,
      }),
    ).resolves.toBeUndefined();
    consoleError.mockRestore();
  });
});
