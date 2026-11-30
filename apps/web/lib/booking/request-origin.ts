import { sql } from "drizzle-orm";
import { appointments, bookingIntakeSubmissions } from "@openpims/db";

/** Durable owner provenance survives later edits to the appointment notes. */
export function appointmentClientRequestSql() {
  return sql<boolean>`(exists (
    select 1 from ${bookingIntakeSubmissions}
    where ${bookingIntakeSubmissions.practiceId}=${appointments.practiceId}
      and ${bookingIntakeSubmissions.appointmentId}=${appointments.id}
      and ${bookingIntakeSubmissions.patientId}=${appointments.patientId}
      and ${bookingIntakeSubmissions.clientId}=${appointments.clientId}
  ) or coalesce(${appointments.notes} like '[Portal request] %' or ${appointments.notes} like '[Online request] %', false))`;
}
