import { describe, expect, it, vi } from "vitest";
import { PgDialect, integer, pgTable, uuid } from "drizzle-orm/pg-core";
import { clients, visitCloseouts } from "@openpims/db";
import { idIn, insertBatches, insertInBatches } from "../batches";

const numbers = (length: number) => Array.from({ length }, (_, n) => n);

describe("insertBatches", () => {
  it("keeps every row once, in order, in parts of at most 500", () => {
    const batches = insertBatches(clients, numbers(1_201));
    expect(batches.map((batch) => batch.length)).toEqual([500, 500, 201]);
    expect(batches.flat()).toEqual(numbers(1_201));
    expect(insertBatches(clients, [])).toEqual([]);
  });

  it("takes fewer rows of a table so wide that 500 rows are too many values", () => {
    const wide = pgTable(
      "wide",
      Object.fromEntries(numbers(200).map((n) => [`c${n}`, integer(`c${n}`)])),
    );
    const [first] = insertBatches(wide, numbers(1_000));
    expect(first).toHaveLength(327);
    expect(first!.length * 200).toBeLessThanOrEqual(65_534);
  });
});

describe("insertInBatches", () => {
  it("sends one insert for each part and none for an empty list", async () => {
    const values = vi.fn(async (_rows: unknown[]) => {});
    const db = { insert: vi.fn(() => ({ values })) };
    const rows = numbers(501).map((n) => ({
      practiceId: "practice",
      firstName: "Owner",
      lastName: String(n),
    }));
    await insertInBatches(db as never, clients, rows);
    expect(values.mock.calls.map(([batch]) => batch.length)).toEqual([500, 1]);
    await insertInBatches(db as never, clients, []);
    expect(values).toHaveBeenCalledTimes(2);
  });
});

describe("idIn", () => {
  const list = pgTable("list", { id: uuid("id") });

  it("sends the whole list as one value", () => {
    const query = new PgDialect().sqlToQuery(idIn(list.id, ["a", "b"]));
    expect(query).toMatchObject({
      sql: '"list"."id" = any($1::uuid[])',
      params: ["{a,b}"],
    });
    expect(
      new PgDialect().sqlToQuery(idIn(visitCloseouts.id, [])).params,
    ).toEqual(["{}"]);
  });
});
