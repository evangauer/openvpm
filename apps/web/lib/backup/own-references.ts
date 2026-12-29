import { and, getTableColumns, isNotNull, or, sql, type SQL } from "drizzle-orm";
import { getTableConfig, type PgTable } from "drizzle-orm/pg-core";

/**
 * Matches rows that refer to a record the clinic doesn't own.
 *
 * A backup is a file anyone can edit, and the database accepts a reference to
 * any existing record, another clinic's included. Keys that carry the clinic
 * are tied to it by the database itself, so only the others are checked.
 */
export function refersToAnotherClinic(
  table: PgTable,
  practiceId: string,
): SQL | undefined {
  return or(
    ...getTableConfig(table).foreignKeys.flatMap((key) => {
      const { columns, foreignColumns, foreignTable } = key.reference();
      const owner = getTableColumns(foreignTable).practiceId;
      if (!owner || columns.some((column) => column.name === owner.name)) {
        return [];
      }
      const sameRecord = columns.map(
        (column, index) =>
          sql`owned.${sql.identifier(foreignColumns[index]!.name)} = ${column}`,
      );
      return [
        and(
          ...columns.map((column) => isNotNull(column)),
          sql`not exists (
            select 1 from ${foreignTable} owned
            where ${and(...sameRecord)}
              and owned.${sql.identifier(owner.name)} = ${practiceId}
          )`,
        ),
      ];
    }),
  );
}
