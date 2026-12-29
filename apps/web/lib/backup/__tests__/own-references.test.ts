import { describe, expect, it } from "vitest";
import { getTableColumns, getTableName } from "drizzle-orm";
import {
  PgDialect,
  getTableConfig,
  type PgTable,
} from "drizzle-orm/pg-core";
import * as schema from "@openpims/db";
import { refersToAnotherClinic } from "../own-references";
import { PRACTICE_EXPORT_SECTIONS } from "../export";

const conditionFor = (table: PgTable) => {
  const condition = refersToAnotherClinic(table, "practice-1");
  return condition && new PgDialect().sqlToQuery(condition);
};

describe("refersToAnotherClinic", () => {
  it("looks for the clinic's own record behind a plain reference", () => {
    const query = conditionFor(schema.locationMessaging)!;
    expect(query.sql.replace(/\s+/g, " ")).toBe(
      '("location_messaging"."location_id" is not null and not exists ( select 1 from "locations" owned where owned."id" = "location_messaging"."location_id" and owned."practice_id" = $1 ))',
    );
    expect(query.params).toEqual(["practice-1"]);
  });

  it("leaves a reference that carries the clinic to the database", () => {
    // Every reference of a care reminder is tied to its clinic.
    expect(conditionFor(schema.careReminders)).toBeUndefined();
  });

  it("covers every plain reference of every restored table", () => {
    for (const section of PRACTICE_EXPORT_SECTIONS) {
      if (section === "signedConsentEvidence") continue;
      const table = schema[section] as PgTable;
      const condition = conditionFor(table)?.sql ?? "";
      for (const key of getTableConfig(table).foreignKeys) {
        const { columns, foreignTable } = key.reference();
        if (
          !("practiceId" in getTableColumns(foreignTable)) ||
          columns.some((column) => column.name === "practice_id")
        ) {
          continue;
        }
        for (const column of columns) {
          expect(condition, `${section}.${column.name}`).toContain(
            `"${getTableName(table)}"."${column.name}" is not null`,
          );
        }
      }
    }
  });
});
