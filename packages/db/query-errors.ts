import { DrizzleQueryError } from "drizzle-orm";
import { PgPreparedQuery } from "drizzle-orm/pg-core";

/**
 * A failed query is reported with every value it was given: clients' details,
 * medical notes, password hashes. Those errors end up in logs, in alerts and
 * in answers to the browser. This keeps what helps to find the cause (the
 * database's own reason, its code, the table and the constraint) and drops the
 * values, for every query, where the error is made.
 */
export function withoutQueryValues(error: unknown, depth = 0): unknown {
  if (!(error instanceof Error) || depth === 6) return error;
  if (isPostgresReply(error)) return withoutRefusedRow(error);

  const cause = withoutQueryValues(error.cause, depth + 1);
  // Never throws: that would hide what went wrong.
  if (cause !== error.cause) Reflect.set(error, "cause", cause);
  if (error instanceof DrizzleQueryError) {
    const before = error.message;
    error.params = [];
    error.message = `Failed query: ${cause instanceof Error ? cause.message : "unknown reason"}`;
    error.stack = error.stack?.replace(before, () => error.message);
  }
  return error;
}

/** Every refusal says how severe it is. The driver's class loses its name in a build. */
function isPostgresReply(error: Error): boolean {
  return "severity_local" in error;
}

/**
 * What PostgreSQL reported, in a new error: the driver keeps the query's values
 * on its own one, and locks that.
 */
function withoutRefusedRow(error: Error): Error {
  // PostgreSQL repeats the refused row in these two.
  const { detail: _detail, where: _where, ...report } = error as Error & Record<string, unknown>;
  // A value of the wrong kind is quoted: `invalid input syntax for type date:
  // "12/40/2026"`. Refused constraints and tables are quoted too, but under
  // other codes.
  const message = String(report.code).startsWith("22")
    ? error.message.replace(/"[^]*"/, '"…"')
    : error.message;
  const clean = Object.assign(new Error(message), report, {
    name: "PostgresError",
    stack: error.stack?.replace(error.message, () => message),
  });
  return Object.setPrototypeOf(clean, Object.getPrototypeOf(error));
}

/** Whether something failed in the database or on the way to it. */
export function isDatabaseError(error: unknown): boolean {
  return errorChain(error).some(
    (link) =>
      link instanceof DrizzleQueryError ||
      isPostgresReply(link) ||
      ("code" in link && /^CONNECT(ION)?_/.test(String(link.code))) ||
      ("syscall" in link && link.syscall === "connect"),
  );
}

/**
 * The constraint PostgreSQL refused a query for, if that is why it failed.
 * Drizzle wraps the database's error, so its code is not on the outer one.
 */
export function refusedByConstraint(error: unknown, constraint: string): boolean {
  let current = error;
  for (let depth = 0; depth < 6; depth += 1) {
    if (typeof current !== "object" || current === null) return false;
    if ("constraint_name" in current && current.constraint_name === constraint) return true;
    current = "cause" in current ? current.cause : null;
  }
  return false;
}

function errorChain(error: unknown): Error[] {
  const chain: Error[] = [];
  let current = error;
  while (current instanceof Error && !chain.includes(current) && chain.length < 6) {
    chain.push(current);
    current = current.cause;
  }
  return chain;
}

type RunQuery = (
  query: string,
  params: unknown[],
  run: () => Promise<unknown>,
) => Promise<unknown>;

const INSTALLED = Symbol.for("openvpm.query-errors");

/** Drizzle makes the error in one place that all of its queries go through. */
export function keepValuesOutOfQueryErrors(): void {
  const prepared = PgPreparedQuery.prototype as unknown as {
    queryWithCache: RunQuery & { [INSTALLED]?: true };
  };
  if (prepared.queryWithCache[INSTALLED]) return;

  const runQuery = prepared.queryWithCache;
  const guarded: RunQuery = async function (this: unknown, ...query) {
    try {
      return await runQuery.apply(this, query);
    } catch (error) {
      throw withoutQueryValues(error);
    }
  };
  prepared.queryWithCache = Object.assign(guarded, { [INSTALLED]: true as const });
}
