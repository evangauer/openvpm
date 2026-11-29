import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  runAfterResponse: vi.fn(),
  withTenant: vi.fn(),
}));

vi.mock("@/lib/after-response", () => ({
  runAfterResponse: mocks.runAfterResponse,
}));
vi.mock("@/lib/tenant-db", () => ({ withTenant: mocks.withTenant }));

const {
  ACTIVITY_TOUCH_INTERVAL_MS,
  noteAuthenticatedActivity,
  recordActivity,
  resetActivityThrottleForTests,
  shouldTouchActivity,
} = await import("../user-activity");

const USER = "00000000-0000-4000-8000-000000000001";
const OTHER_USER = "00000000-0000-4000-8000-000000000002";
const PRACTICE = "00000000-0000-4000-8000-0000000000aa";

beforeEach(() => resetActivityThrottleForTests());
afterEach(() => vi.clearAllMocks());

describe("shouldTouchActivity", () => {
  it("allows one touch per user per hour", () => {
    const start = Date.parse("2026-11-29T10:00:00Z");
    expect(shouldTouchActivity(USER, start)).toBe(true);
    expect(shouldTouchActivity(USER, start + 1)).toBe(false);
    expect(shouldTouchActivity(OTHER_USER, start + 1)).toBe(true);
    expect(
      shouldTouchActivity(USER, start + ACTIVITY_TOUCH_INTERVAL_MS - 1),
    ).toBe(false);
    expect(shouldTouchActivity(USER, start + ACTIVITY_TOUCH_INTERVAL_MS)).toBe(
      true,
    );
  });
});

describe("noteAuthenticatedActivity", () => {
  it("defers the write until after the response and throttles it", () => {
    const now = Date.parse("2026-11-29T10:00:00Z");
    noteAuthenticatedActivity({} as never, { userId: USER, practiceId: PRACTICE }, now);
    noteAuthenticatedActivity({} as never, { userId: USER, practiceId: PRACTICE }, now + 5_000);
    expect(mocks.runAfterResponse).toHaveBeenCalledTimes(1);
    expect(mocks.runAfterResponse).toHaveBeenCalledWith(
      "activity",
      expect.any(Function),
    );
    expect(mocks.withTenant).not.toHaveBeenCalled();
  });
});

describe("recordActivity", () => {
  it("writes in the user's tenant scope with skip-locked, hour-gated updates", async () => {
    const statements: string[] = [];
    mocks.withTenant.mockImplementation(
      async (_db: unknown, practiceId: string, fn: (tx: unknown) => unknown) => {
        expect(practiceId).toBe(PRACTICE);
        return fn({
          execute: async (query: { queryChunks: unknown[] }) => {
            statements.push(
              query.queryChunks
                .map((chunk) =>
                  typeof chunk === "object" && chunk && "value" in chunk
                    ? (chunk as { value: string[] }).value.join("")
                    : "?",
                )
                .join(""),
            );
          },
        });
      },
    );
    await recordActivity({} as never, { userId: USER, practiceId: PRACTICE });
    expect(statements).toHaveLength(2);
    expect(statements[0]).toContain("update users set last_active_at = now()");
    expect(statements[1]).toContain(
      "update practices set last_active_at = now()",
    );
    for (const statement of statements) {
      expect(statement).toContain("for update skip locked");
      expect(statement).toContain("interval '1 hour'");
    }
  });
});
