import { sql, type SQL } from "drizzle-orm";

/**
 * A booking must link a patient to its own client in the same practice.
 * Keep soft-deleted history for conversion reporting. Operational callers can
 * filter deleted appointments separately. Sample provenance survives reseeds.
 */
export function activationAppointments(practiceId: SQL, settings: SQL) {
  return sql`
    select a.id, a.created_at,
           c.id as client_id, c.created_at as client_created_at,
           pt.created_at as patient_created_at
    from appointments a
    join patients pt on pt.id = a.patient_id
      and pt.practice_id = a.practice_id and pt.client_id = a.client_id
    join clients c on c.id = a.client_id and c.practice_id = a.practice_id
    where a.practice_id = ${practiceId}
      and not (coalesce(${settings} -> 'demoData' -> 'appointmentIds', '[]'::jsonb) @> to_jsonb(a.id::text))
      and not (coalesce(${settings} -> 'demoData' -> 'patientIds', '[]'::jsonb) @> to_jsonb(pt.id::text))
      and not (coalesce(${settings} -> 'demoData' -> 'clientIds', '[]'::jsonb) @> to_jsonb(c.id::text))
  `;
}
