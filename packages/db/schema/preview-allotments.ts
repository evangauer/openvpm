import { sql } from "drizzle-orm";
import {
  check,
  integer,
  pgTable,
  primaryKey,
  uuid,
  varchar,
} from "drizzle-orm/pg-core";
import { practices } from "./practices";

/** Pre-card reservations are never billed or reported to Stripe. */
export const previewReservations = pgTable(
  "preview_reservations",
  {
    practiceId: uuid("practice_id")
      .notNull()
      .references(() => practices.id),
    resource: varchar("resource", { length: 16 }).notNull(),
    sourceKey: varchar("source_key", { length: 200 }).notNull(),
    quantity: integer("quantity").notNull(),
  },
  (t) => ({
    pk: primaryKey({ columns: [t.practiceId, t.resource, t.sourceKey] }),
    quantityCheck: check(
      "preview_reservation_quantity",
      sql`${t.quantity} > 0`,
    ),
    resourceCheck: check(
      "preview_reservation_resource",
      sql`${t.resource} in ('ai', 'forms', 'email', 'uploadBytes')`,
    ),
  }),
);
