import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type Pool = { max: number; busy: number; waiting: Array<() => void> };

const state = vi.hoisted(() => ({ pools: [] as Pool[] }));

// A stand-in for the driver that hands out at most `max` connections and lets
// everyone else wait, which is all these tests are about.
vi.mock("postgres", () => ({
  default: (_url: string, options: { max?: number } = {}) => {
    const pool: Pool = { max: options.max ?? 10, busy: 0, waiting: [] };
    state.pools.push(pool);
    return pool;
  },
}));

vi.mock("drizzle-orm/postgres-js", () => ({
  drizzle: (pool: Pool) => ({
    pool,
    async transaction<T>(run: (tx: unknown) => Promise<T>): Promise<T> {
      if (pool.busy >= pool.max) {
        await new Promise<void>((resolve) => pool.waiting.push(resolve));
      }
      pool.busy += 1;
      try {
        return await run({ pool });
      } finally {
        pool.busy -= 1;
        pool.waiting.shift()?.();
      }
    },
  }),
}));

type Tx = { pool: Pool };

async function database() {
  const { db } = await import("@openpims/db/client");
  return db as unknown as {
    pool: Pool;
    transaction<T>(run: (tx: Tx) => Promise<T>): Promise<T>;
  };
}

describe("database pools", () => {
  beforeEach(() => {
    vi.resetModules();
    state.pools.length = 0;
    globalThis.__openpimsDb = undefined;
    vi.stubEnv("DATABASE_URL", "postgres://app@127.0.0.1:5432/unused");
    vi.stubEnv("DATABASE_POOL_MAX", "");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    globalThis.__openpimsDb = undefined;
  });

  it.each([["10"], ["3"], ["1"]])(
    "finishes requests that each need a second transaction, with %s connections",
    async (max) => {
      vi.stubEnv("DATABASE_POOL_MAX", max);
      const db = await database();
      const request = () =>
        db.transaction(async () => {
          await new Promise((resolve) => setTimeout(resolve, 1));
          return db.transaction(async () => db.transaction(async () => "done"));
        });

      const outcome = await Promise.race([
        Promise.all(Array.from({ length: 40 }, request)),
        new Promise((resolve) => setTimeout(() => resolve("stuck"), 2_000)),
      ]);

      expect(outcome).toEqual(Array.from({ length: 40 }, () => "done"));
    },
  );

  it("keeps work outside a transaction on the main pool", async () => {
    const db = await database();
    const main = db.pool;
    const inside = await db.transaction(async (tx) => [tx.pool, db.pool]);
    const afterwards = db.pool;

    expect(inside[0]).toBe(main);
    expect(inside[1]).not.toBe(main);
    expect(inside[1]!.max).toBeLessThan(main.max);
    expect(afterwards).toBe(main);
    expect(state.pools).toHaveLength(2);
  });
});
