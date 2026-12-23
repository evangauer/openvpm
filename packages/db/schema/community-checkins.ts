import { sql } from "drizzle-orm";
import { boolean, check, pgTable, varchar } from "drizzle-orm/pg-core";

// One voluntary answer, independent of users, installations and clinic records.
// A withdrawn receipt keeps only its digest so a late retry cannot restore it.
export const communityCheckins = pgTable(
  "community_checkins",
  {
    receiptHash: varchar("receipt_hash", { length: 64 }).primaryKey(),
    country: varchar("country", { length: 2 }),
    activity: varchar("activity", { length: 16 }),
    mapConsent: boolean("map_consent").notNull().default(false),
  },
  (table) => ({
    response: check(
      "community_checkins_response",
      sql`(${table.country} is null and ${table.activity} is null and not ${table.mapConsent})
        or (${table.country} is not null and ${table.country} ~ '^[A-Z]{2}$'
          and ${table.activity} is not null and ${table.activity} in ('exploring','building','piloting','running'))`,
    ),
  }),
);
