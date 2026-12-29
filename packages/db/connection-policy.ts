const DEFAULT_POOL_SIZE = 10;

/** DATABASE_POOL_MAX, when it is set. */
export function databasePoolMax(): number | undefined {
  const raw = process.env.DATABASE_POOL_MAX?.trim();
  if (!raw) return undefined;

  const value = Number(raw);
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error("DATABASE_POOL_MAX must be a positive integer");
  }
  return value;
}

/** How many requests in one server process can use the database at once. */
export function databasePoolSize(): number {
  return databasePoolMax() ?? DEFAULT_POOL_SIZE;
}

/**
 * Detect transaction-pooler URLs without substring matching attacker-
 * controlled credentials, paths, or query values.
 */
export function isPooledDatabaseConnection(value: string): boolean {
  try {
    const url = new URL(value);
    const hostname = url.hostname.toLowerCase();
    const supabasePooler =
      hostname === "pooler.supabase.com" ||
      hostname.endsWith(".pooler.supabase.com");
    return (
      supabasePooler ||
      url.port === "6543" ||
      url.searchParams.get("pgbouncer")?.toLowerCase() === "true"
    );
  } catch {
    return false;
  }
}
