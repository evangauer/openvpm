import { vi } from "vitest";

/**
 * A minimal stand-in for a Drizzle transaction, enough for the usage ledger:
 * queued select results, a recorded insert, raw execute, and row updates.
 */
export function createFakeTx() {
  const selectResults: unknown[][] = [];
  const executeResults: unknown[][] = [];
  const insertResults: unknown[][] = [];
  const calls: string[] = [];

  const select = vi.fn((_columns?: unknown) => {
    const result = selectResults.shift() ?? [];
    calls.push("select");
    const builder: Record<string, unknown> = {};
    for (const method of ["from", "where", "limit", "innerJoin", "leftJoin", "orderBy", "groupBy"]) {
      builder[method] = vi.fn(() => builder);
    }
    builder.for = vi.fn(async () => result);
    builder.then = (
      resolve: (value: unknown[]) => unknown,
      reject?: (error: unknown) => unknown,
    ) => Promise.resolve(result).then(resolve, reject);
    return builder;
  });

  const execute = vi.fn(async (_query: unknown) => {
    calls.push("execute");
    return executeResults.shift() ?? [];
  });

  const onConflictDoNothing = vi.fn((_config: unknown) => ({
    returning: vi.fn(async () => insertResults.shift() ?? [{ id: "usage-1" }]),
  }));
  const insertValues = vi.fn((_values: Record<string, unknown>) => {
    calls.push("insert");
    return { onConflictDoNothing };
  });
  const insert = vi.fn(() => ({ values: insertValues }));

  const updateWhere = vi.fn(async (_condition: unknown) => undefined);
  const updateSet = vi.fn((_values: unknown) => ({ where: updateWhere }));
  const update = vi.fn(() => ({ set: updateSet }));

  return {
    tx: { select, execute, insert, update },
    selectResults,
    executeResults,
    insertResults,
    calls,
    select,
    execute,
    insertValues,
    onConflictDoNothing,
    updateSet,
  };
}

export const PRACTICE_ID = "00000000-0000-4000-8000-0000000000aa";

/**
 * An active monthly Cloud practice, period Nov 3 – Dec 3 2026, whose
 * subscription already carries the overage prices.
 */
export function activePractice(overrides: Record<string, unknown> = {}) {
  return {
    id: PRACTICE_ID,
    tier: "cloud",
    billingStatus: "active",
    trialEndsAt: null,
    billingCadence: "month",
    billingPeriodStart: new Date("2026-11-03T15:00:00Z"),
    billingPeriodEnd: new Date("2026-12-03T15:00:00Z"),
    usagePeriodStart: new Date("2026-11-03T15:00:00Z"),
    usagePeriodEnd: new Date("2026-12-03T15:00:00Z"),
    billedLocationQuantity: 1,
    recoveryHold: false,
    usageMetersAttachedAt: new Date("2026-11-01T00:00:00Z"),
    ...overrides,
  };
}
