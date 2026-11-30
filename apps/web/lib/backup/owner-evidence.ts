type Row = Record<string, unknown>;
const object = (value: unknown): value is Row => Boolean(value && typeof value === "object" && !Array.isArray(value));
const date = (value: unknown) => value instanceof Date ? value.getTime() : typeof value === "string" ? new Date(value).getTime() : NaN;
/** Pure validation runs before restore sets recovery hold or writes any row. */
export function validateOwnerEvidence(backup: Row): string[] {
  const rows=(section:string):Row[]=>Array.isArray(backup[section]) ? backup[section].filter(object) : [];
  const map=(section:string)=>new Map(rows(section).map(row=>[row.id,row]));
  const pets=map("patients"),appts=map("appointments"),rxs=map("prescriptions"),users=map("users"),clients=map("clients"),events=map("prescriptionEvents");
  const errors:string[]=[];
  const operations=new Set<string>(),pending=new Set<string>();
  for (const section of ["bookingIntakeSubmissions","ownerRequests"]) for (const row of rows(section)) {
    const fail=(message:string)=>errors.push(`${section}[${String(row.id)}] ${message}`);
    const pet=pets.get(row.patientId),client=clients.get(row.clientId);
    if (row.practiceId !== backup.practiceId || !pet || pet.practiceId !== backup.practiceId || pet.clientId !== row.clientId || !client || client.practiceId !== backup.practiceId) fail("must retain the exact practice, patient and household identity.");
    if (!Number.isFinite(date(row.submittedAt))) fail("requires a valid submission time.");
    if (row.appointmentId != null) {const appt=appts.get(row.appointmentId);if (!appt || appt.practiceId !== row.practiceId || appt.patientId !== row.patientId || appt.clientId !== row.clientId) fail("appointment identity does not match the owner submission.");}
    if (section === "bookingIntakeSubmissions") {
      if (!["public","portal"].includes(String(row.channel)) || !row.appointmentId || (row.ownerReason != null && typeof row.ownerReason !== "string") || !Array.isArray(row.answers) || row.answers.some(answer=>!object(answer) || typeof answer.key !== "string" || typeof answer.label !== "string" || typeof answer.required !== "boolean" || (answer.answer !== null && typeof answer.answer !== "string"))) fail("has invalid original intake provenance.");
      if ((row.reviewedAt == null) !== (row.reviewedBy == null)) fail("review time and reviewer must be paired.");
      if (row.reviewedAt != null && (!Number.isFinite(date(row.reviewedAt)) || date(row.reviewedAt)<date(row.submittedAt) || users.get(row.reviewedBy)?.practiceId !== row.practiceId)) fail("has invalid historical review attribution.");
      continue;
    }
    if (!["cancel","reschedule","refill"].includes(String(row.kind)) || (row.kind === "refill" ? !row.prescriptionId || row.appointmentId != null : !row.appointmentId || row.prescriptionId != null)) fail("has an invalid request target.");
    if (row.prescriptionId != null) {const rx=rxs.get(row.prescriptionId);if (!rx || rx.practiceId !== row.practiceId || rx.patientId !== row.patientId) fail("prescription identity does not match the owner submission.");}
    if (typeof row.reason !== "string" || row.reason.trim().length<5 || row.reason.length>2000 || !object(row.snapshot) || !Number.isFinite(date(row.snapshot.updatedAt)) || typeof row.snapshot.status !== "string") fail("has invalid original request content.");
    if (row.kind === "reschedule" ? !/^\d{4}-\d{2}-\d{2}$/.test(String(row.preferredDate)) || !/^([01]\d|2[0-3]):[0-5]\d$/.test(String(row.preferredTime)) : row.preferredDate != null || row.preferredTime != null) fail("has invalid preferred time evidence.");
    const key=`${row.clientId}:${row.operationId}`;
    if (operations.has(key)) fail("duplicates an owner submission operation.");operations.add(key);
    if (row.state === "pending") {
      if (row.decidedAt != null || row.decidedBy != null || row.decisionNote != null || row.result != null) fail("pending requests cannot contain a decision.");
      const target=`${row.appointmentId ?? row.prescriptionId}`;if (pending.has(target)) fail("duplicates a pending request for one target.");pending.add(target);
    } else {
      if (!["accepted","declined"].includes(String(row.state)) || !Number.isFinite(date(row.decidedAt)) || date(row.decidedAt)<date(row.submittedAt) || users.get(row.decidedBy)?.practiceId !== row.practiceId || typeof row.decisionNote !== "string" || row.decisionNote.trim().length<5 || row.decisionNote.length>2000) fail("has invalid historical decision attribution.");
      if (row.state === "declined" && row.result != null) fail("a declined request cannot contain fulfillment evidence.");
      if (row.state === "accepted") {
        if (!object(row.result) || !object(row.result.decisionInput)) {fail("accepted requests require their original replay and result evidence.");continue;}
        if (row.kind === "refill") {
          const event=events.get(row.result.prescriptionEventId);
          if (!event || event.practiceId !== row.practiceId || event.patientId !== row.patientId || event.prescriptionId !== row.prescriptionId || event.operationId !== row.result.operationId || event.operationId !== row.id || !["refill_dispensed","refill_authorized"].includes(String(event.eventType))) fail("refill result must identify the exact prescription event.");
        }
      }
    }
  }
  return errors;
}
