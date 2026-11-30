import { pgTable, uuid, timestamp, text, varchar, jsonb, index, uniqueIndex, foreignKey, check } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { practices } from "./practices";
import { patients } from "./patients";
import { appointments } from "./scheduling";
import { prescriptions } from "./prescriptions";
import { users } from "./users";

export const ownerRequests = pgTable("owner_requests", {
  id: uuid("id").primaryKey().defaultRandom(),
  practiceId: uuid("practice_id").notNull().references(() => practices.id),
  clientId: uuid("client_id").notNull(),
  patientId: uuid("patient_id").notNull(),
  appointmentId: uuid("appointment_id"),
  prescriptionId: uuid("prescription_id"),
  kind: varchar("kind", { length: 20 }).$type<"cancel" | "reschedule" | "refill">().notNull(),
  state: varchar("state", { length: 20 }).$type<"pending" | "accepted" | "declined">().notNull().default("pending"),
  operationId: uuid("operation_id").notNull(),
  reason: text("reason").notNull(),
  snapshot: jsonb("snapshot").$type<{ startTime?: string; endTime?: string; updatedAt: string; status: string }>().notNull(),
  result: jsonb("result").$type<{ confirmationRequired?: boolean; prescriptionEventId?: string; operationId?: string; decisionInput?: Record<string, string | null>; targetUpdatedAt?: string }>(),
  preferredDate: varchar("preferred_date", { length: 10 }),
  preferredTime: varchar("preferred_time", { length: 5 }),
  submittedAt: timestamp("submitted_at", { withTimezone: true }).notNull().defaultNow(),
  decidedAt: timestamp("decided_at", { withTimezone: true }),
  decidedBy: uuid("decided_by"),
  decisionNote: text("decision_note"),
}, (t) => ({
  practiceIdUq: uniqueIndex("owner_requests_practice_id_uq").on(t.practiceId,t.id),
  operationUq: uniqueIndex("owner_requests_operation_uq").on(t.practiceId,t.clientId,t.operationId),
  pendingAppointmentUq: uniqueIndex("owner_requests_pending_appointment_uq").on(t.practiceId,t.appointmentId).where(sql`${t.state} = 'pending'`),
  pendingPrescriptionUq: uniqueIndex("owner_requests_pending_prescription_uq").on(t.practiceId,t.prescriptionId).where(sql`${t.state} = 'pending'`),
  inboxIdx: index("owner_requests_inbox_idx").on(t.practiceId,t.state,t.submittedAt),
  patientFk: foreignKey({columns:[t.practiceId,t.patientId,t.clientId],foreignColumns:[patients.practiceId,patients.id,patients.clientId], name:"owner_requests_patient_fk"}),
  appointmentFk: foreignKey({columns:[t.practiceId,t.appointmentId,t.patientId,t.clientId],foreignColumns:[appointments.practiceId,appointments.id,appointments.patientId,appointments.clientId],name:"owner_requests_appointment_fk"}),
  prescriptionFk: foreignKey({columns:[t.practiceId,t.prescriptionId,t.patientId],foreignColumns:[prescriptions.practiceId,prescriptions.id,prescriptions.patientId],name:"owner_requests_prescription_fk"}),
  decisionActorFk: foreignKey({columns:[t.practiceId,t.decidedBy],foreignColumns:[users.practiceId,users.id],name:"owner_requests_actor_fk"}),
  kindCheck: check("owner_requests_kind_check",sql`(${t.kind} in ('cancel','reschedule') and ${t.appointmentId} is not null and ${t.prescriptionId} is null) or (${t.kind} = 'refill' and ${t.prescriptionId} is not null and ${t.appointmentId} is null)`),
  stateCheck: check("owner_requests_state_check",sql`(${t.state} = 'pending' and ${t.decidedAt} is null and ${t.decidedBy} is null and ${t.decisionNote} is null) or (${t.state} in ('accepted','declined') and ${t.decidedAt} is not null and ${t.decidedBy} is not null and ${t.decisionNote} is not null and length(btrim(${t.decisionNote})) >= 5)`),
}));
