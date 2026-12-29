import { getTableColumns, sql, type SQL } from "drizzle-orm";
import type { PgColumn, PgTable } from "drizzle-orm/pg-core";
import type { Database } from "@openpims/db/client";

/** The database driver refuses a statement that carries more values. */
const MAX_VALUES_PER_STATEMENT = 65_534;
const MAX_ROWS_PER_INSERT = 500;

/**
 * Splits rows into parts that each fit in one insert. A row takes one value
 * per column, so a few thousand rows of a wide table are already too many for
 * a single statement.
 */
export function insertBatches<Row>(table: PgTable, rows: Row[]): Row[][] {
  const columns = Object.keys(getTableColumns(table)).length;
  const size = Math.min(
    MAX_ROWS_PER_INSERT,
    Math.floor(MAX_VALUES_PER_STATEMENT / columns),
  );
  const batches: Row[][] = [];
  for (let start = 0; start < rows.length; start += size) {
    batches.push(rows.slice(start, start + size));
  }
  return batches;
}

/** Inserts any number of rows. Run it in a transaction to keep all or none. */
export async function insertInBatches<Table extends PgTable>(
  db: Pick<Database, "insert">,
  table: Table,
  rows: Table["$inferInsert"][],
): Promise<void> {
  for (const batch of insertBatches(table, rows)) {
    await db.insert(table).values(batch);
  }
}

/**
 * `inArray` for id lists without a known upper size: the whole list travels as
 * one value. Matches nothing when the list is empty.
 */
export function idIn(column: PgColumn, ids: string[]): SQL {
  return sql`${column} = any(${`{${ids.join(",")}}`}::uuid[])`;
}
