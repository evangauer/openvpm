import { AsyncLocalStorage } from "node:async_hooks";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres, { type Sql } from "postgres";
import * as schema from "./schema/index";
import { isPooledDatabaseConnection } from "./connection-policy";
import { keepValuesOutOfQueryErrors, withoutQueryValues } from "./query-errors";

type DbClient = ReturnType<typeof drizzle<typeof schema>>;
type PostgresOptions = NonNullable<Parameters<typeof postgres>[1]>;
type CachedDb = {
  url: string;
  client: Sql;
  db: DbClient;
  /** Serves transactions opened while this pool's connection is still held. */
  nested?: CachedDb;
};

declare global {
  // Reuse the same pool across Next dev/HMR module reloads. Without this, each
  // compiled route can leave an idle postgres-js pool behind until Postgres hits
  // its connection cap during browser dogfood runs.
  var __openpimsDb: CachedDb | undefined;
}

let _pool: CachedDb | null = null;

const DEFAULT_POOL_MAX = 10;
const NESTED_POOL_MAX = 3;

/**
 * How many transactions the running code already holds a connection for.
 *
 * Some work must commit on its own while a request's transaction is still open:
 * rate limits, file reservations, usage records. If it took its connection from
 * the same pool, a handful of requests could each hold one connection while
 * waiting for a second, and none would ever finish. So a transaction opened
 * inside another one draws from the next pool. Waiting only ever goes from one
 * pool to the next, which means the last one always completes.
 */
const heldTransactions = new AsyncLocalStorage<number>();

function getConnectionString() {
  const url = process.env.DATABASE_URL;
  if (!url) {
    throw new Error("DATABASE_URL environment variable is not set");
  }
  return url;
}

// Supabase's transaction pooler (PgBouncer, port 6543) does not support the
// prepared statements postgres-js uses by default, so disable them for pooled
// connections. Direct/local connections keep prepares on for performance.
function databasePoolMax(): number | undefined {
  const raw = process.env.DATABASE_POOL_MAX?.trim();
  if (!raw) return undefined;

  const value = Number(raw);
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error("DATABASE_POOL_MAX must be a positive integer");
  }
  return value;
}

function createDb(url: string, level: number): CachedDb {
  const options: PostgresOptions = isPooledDatabaseConnection(url)
    ? { prepare: false }
    : {};
  const max = databasePoolMax();
  if (max) {
    options.max = max;
  }
  if (level > 0) {
    options.max = Math.min(max ?? DEFAULT_POOL_MAX, NESTED_POOL_MAX);
  }

  keepValuesOutOfQueryErrors();
  const client = postgres(url, options);
  return {
    url,
    client,
    db: drizzle(client, { schema }),
  };
}

function rootPool(): CachedDb {
  const url = getConnectionString();

  if (process.env.NODE_ENV !== "production") {
    const cached = globalThis.__openpimsDb;
    if (cached?.url === url) {
      return cached;
    }

    const next = createDb(url, 0);
    globalThis.__openpimsDb = next;
    return next;
  }

  return (_pool ??= createDb(url, 0));
}

function getDb(level: number): DbClient {
  let pool = rootPool();
  for (let depth = 1; depth <= level; depth += 1) {
    pool = pool.nested ??= createDb(pool.url, depth);
  }
  return pool.db;
}

export const db = new Proxy({} as DbClient, {
  get(_target, prop) {
    const level = heldTransactions.getStore() ?? 0;
    const pool = getDb(level);
    if (prop === "transaction") {
      const transaction: DbClient["transaction"] = async (run, config) => {
        try {
          return await pool.transaction(
            (tx) => heldTransactions.run(level + 1, () => run(tx)),
            config,
          );
        } catch (error) {
          // Some checks only run at commit, which is not a query of its own.
          throw withoutQueryValues(error);
        }
      };
      return transaction;
    }
    return (pool as any)[prop];
  },
});

export type Database = DbClient;
