import { DrizzleQueryError, eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { inspect } from "node:util";
import { beforeAll, describe, expect, it } from "vitest";
import { clients } from "@openpims/db";
import {
  isDatabaseError,
  keepValuesOutOfQueryErrors,
  withoutQueryValues,
} from "@openpims/db/query-errors";

/** In a build, the driver's class has a name like this one. */
class k extends postgres.PostgresError {}

/** What the driver throws: the reply of PostgreSQL, with the query locked onto it. */
const reply = (fields: { code: string; message: string; [field: string]: string }) => {
  const error = new k({ severity_local: "ERROR", severity: "ERROR", ...fields } as never);
  return Object.defineProperties(error, {
    stack: { value: `${error.stack}\n    at query (/app/server.js:1:1)` },
    query: { value: "select $1" },
    parameters: { value: ["ada@example.test", "Private note"] },
    args: { value: ["ada@example.test", "Private note"] },
  });
};

const refused = () =>
  reply({
    message:
      'duplicate key value violates unique constraint "users_email_unique"',
    code: "23505",
    constraint_name: "users_email_unique",
    table_name: "users",
    detail: "Key (email)=(ada@example.test) already exists.",
    where: "unnamed portal parameter $1 = 'ada@example.test'",
  });

/** Drizzle itself, on a driver that refuses every query. */
function refusingDatabase() {
  const query = () =>
    Object.assign(Promise.reject(refused()), {
      values: () => Promise.reject(refused()),
    });
  const pending = () => {
    const result = query();
    result.catch(() => undefined);
    return result;
  };
  return drizzle({
    options: { parsers: {}, serializers: {} },
    unsafe: pending,
  } as never);
}

async function failure(run: PromiseLike<unknown>): Promise<Error> {
  return Promise.resolve(run).then(
    () => {
      throw new Error("the query was not refused");
    },
    (error) => error as Error,
  );
}

describe("errors of failed queries", () => {
  beforeAll(() => {
    keepValuesOutOfQueryErrors();
    // Loading the database client twice must not wrap it twice.
    keepValuesOutOfQueryErrors();
  });

  it.each([
    [
      "a read",
      () =>
        refusingDatabase()
          .select()
          .from(clients)
          .where(eq(clients.email, "ada@example.test")),
    ],
    [
      "a write",
      () =>
        refusingDatabase()
          .update(clients)
          .set({ notes: "Private $& note" })
          .where(eq(clients.email, "ada@example.test")),
    ],
  ])("keep the reason and drop the values of %s", async (_name, run) => {
    const error = await failure(run());

    expect(error.message).toBe(
      'Failed query: duplicate key value violates unique constraint "users_email_unique"',
    );
    expect(error.stack).toMatch(/^Error: Failed query: duplicate key/);
    expect(error.cause).toMatchObject({
      code: "23505",
      constraint_name: "users_email_unique",
      table_name: "users",
    });
    // What `console.error(error)` would write.
    expect(inspect(error, { depth: 10, showHidden: true })).not.toMatch(
      /ada@example\.test|Private/,
    );
    expect(isDatabaseError(error)).toBe(true);
  });

  it("drops the refused row when a check fails at commit", () => {
    expect(isDatabaseError(refused())).toBe(true);
    const error = withoutQueryValues(refused());
    expect(inspect(error, { showHidden: true })).not.toContain("ada@example.test");
    expect(error).toBeInstanceOf(postgres.PostgresError);
    expect(error).toMatchObject({
      name: "PostgresError",
      code: "23505",
      constraint_name: "users_email_unique",
      message:
        'duplicate key value violates unique constraint "users_email_unique"',
      stack: expect.stringMatching(/: duplicate[^]*at query/),
    });
    expect(isDatabaseError(error)).toBe(true);
  });

  it.each([
    [
      "22P02",
      'invalid input syntax for type uuid: "Ada "the" Owner, 555-0100"',
      'invalid input syntax for type uuid: "…"',
    ],
    [
      "22003",
      'value "5550100555" is out of range for type integer',
      'value "…" is out of range for type integer',
    ],
  ])("blanks the value PostgreSQL quotes in its own reason (%s)", (code, said, kept) => {
    const error = new DrizzleQueryError(
      "select $1",
      ["Ada"],
      reply({ code, message: said }),
    );
    const outer = new Error("Could not save.", { cause: error });
    // Each transaction the error passes through does this once more.
    for (let pass = 0; pass < 2; pass += 1) {
      expect(withoutQueryValues(outer)).toBe(outer);
      expect(outer.cause).toBe(error);
      expect(error.message).toBe(`Failed query: ${kept}`);
      expect(error.cause).toMatchObject({ code, message: kept });
    }
    expect(inspect(outer, { depth: 10, showHidden: true })).not.toMatch(
      /Ada|ada@|Private|5550?-?100/,
    );
  });

  it("leaves other errors alone", () => {
    const error = new Error("Choose a client first.", {
      cause: new Error("no client"),
    });
    const { message, stack } = error;
    expect(withoutQueryValues(error)).toBe(error);
    expect(error).toMatchObject({ message, stack });
    expect(withoutQueryValues("text")).toBe("text");
    expect(isDatabaseError(error)).toBe(false);
    expect(isDatabaseError(undefined)).toBe(false);
  });

  it.each([
    { code: "CONNECT_TIMEOUT", message: "write CONNECT_TIMEOUT db.internal:5432" },
    { code: "CONNECTION_CLOSED", message: "write CONNECTION_CLOSED db.internal:5432" },
    { code: "ECONNREFUSED", syscall: "connect", message: "connect ECONNREFUSED 10.0.0.4:5432" },
  ])("counts $code as a database error", ({ message, ...fields }) => {
    expect(isDatabaseError(Object.assign(new Error(message), fields))).toBe(true);
  });
});
