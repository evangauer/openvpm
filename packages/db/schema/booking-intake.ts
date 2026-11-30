import { pgTable, uuid, timestamp, text, jsonb, varchar, foreignKey, index, uniqueIndex } from "drizzle-orm/pg-core";
import { practices } from "./practices";
import { appointments } from "./scheduling";
import { users } from "./users";

/** Original owner statements are preserved separately from clinician-authored notes. */
export const bookingIntakeSubmissions = pgTable("booking_intake_submissions", {
  id: uuid("id").primaryKey().defaultRandom(),
  practiceId: uuid("practice_id").notNull().references(() => practices.id),
  clientId: uuid("client_id").notNull(),
  patientId: uuid("patient_id").notNull(),
  appointmentId: uuid("appointment_id").notNull(),
  channel: varchar("channel", { length: 20 }).notNull(),
  submittedAt: timestamp("submitted_at", { withTimezone: true }).notNull().defaultNow(),
  ownerReason: text("owner_reason"),
  answers: jsonb("answers").$type<Array<{ key: string; label: string; answer: string | null; required: boolean }>>().notNull(),
  reviewedAt: timestamp("reviewed_at", { withTimezone: true }),
  reviewedBy: uuid("reviewed_by"),
}, (t) => ({
  appointmentUq: uniqueIndex("booking_intake_appointment_uq").on(t.practiceId, t.appointmentId),
  tenantIdx: index("booking_intake_practice_idx").on(t.practiceId),
  appointmentFk: foreignKey({ columns: [t.practiceId, t.appointmentId, t.patientId, t.clientId], foreignColumns: [appointments.practiceId, appointments.id, appointments.patientId, appointments.clientId], name: "booking_intake_appointment_fk" }),
  reviewerFk: foreignKey({ columns: [t.practiceId, t.reviewedBy], foreignColumns: [users.practiceId, users.id], name: "booking_intake_reviewer_fk" }),
}));
