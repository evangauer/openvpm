import { sql } from "drizzle-orm";
import { appointments, bookingIntakeSubmissions, ownerRequests } from "@openpims/db";

/** Durable owner provenance survives later edits to the appointment notes. */
export function appointmentClientRequestSql() {
  return sql<boolean>`(exists (
    select 1 from ${bookingIntakeSubmissions}
    where ${bookingIntakeSubmissions.practiceId}=${appointments.practiceId}
      and ${bookingIntakeSubmissions.appointmentId}=${appointments.id}
      and ${bookingIntakeSubmissions.patientId}=${appointments.patientId}
      and ${bookingIntakeSubmissions.clientId}=${appointments.clientId}
  ) or exists (
    select 1 from ${ownerRequests}
    where ${ownerRequests.practiceId}=${appointments.practiceId}
      and ${ownerRequests.appointmentId}=${appointments.id}
      and ${ownerRequests.patientId}=${appointments.patientId}
      and ${ownerRequests.clientId}=${appointments.clientId}
      and ${ownerRequests.kind}='reschedule'
      and ${ownerRequests.state}='accepted'
  ) or coalesce(${appointments.notes} like '[Portal request] %' or ${appointments.notes} like '[Online request] %', false))`;
}
