import { and, eq, isNull, sql } from "drizzle-orm";
import { TRPCError } from "@trpc/server";
import { appointments, patients, prescriptions, ownerRequests } from "@openpims/db";
import type { Database } from "@openpims/db/client";
import { takeAppointmentSchedulingLock } from "@/lib/scheduling/location";
import { effectivePrescriptionStatus } from "@/lib/records/prescription-lifecycle";
import { formatDateInputForTimeZone, dateTimeLocalInputUtcInstant } from "@/lib/date-input";
import { appointmentRequestEligibility } from "./owner-request-policy";

type Db = Pick<Database, "select" | "insert" | "update" | "execute">;
type Request = typeof ownerRequests.$inferSelect;
export type OwnerRequestInput = {
  operationId: string; patientId: string; kind: Request["kind"]; targetId: string;
  reason: string; preferredDate?: string; preferredTime?: string;
};
const conflict = (message = "This request or its clinical record changed. Refresh and review it again.") => new TRPCError({ code: "CONFLICT", message });
const notFound = () => new TRPCError({ code: "NOT_FOUND", message: "Request or record not found" });

/** Call inside an explicit transaction. Target locks precede request locks. */
export async function submitOwnerRequest(db: Db, client: {id: string; practiceId: string}, input: OwnerRequestInput, timezone: string | null) {
  const key = `owner-request:${client.practiceId}:${client.id}:${input.operationId}`;
  await db.execute(sql`select pg_advisory_xact_lock(hashtextextended(${key}, 0))`);
  const [pet] = await db.select({id: patients.id}).from(patients).where(and(
    eq(patients.id,input.patientId),eq(patients.practiceId,client.practiceId),eq(patients.clientId,client.id),eq(patients.status,"active"),isNull(patients.deletedAt),
  )).limit(1);
  if (!pet) throw notFound();
  const [replay] = await db.select().from(ownerRequests).where(and(eq(ownerRequests.practiceId,client.practiceId),eq(ownerRequests.clientId,client.id),eq(ownerRequests.operationId,input.operationId))).limit(1);
  if (replay) {
    if (replay.kind !== input.kind || replay.patientId !== input.patientId || (replay.appointmentId ?? replay.prescriptionId) !== input.targetId || replay.reason !== input.reason || replay.preferredDate !== (input.preferredDate ?? null) || replay.preferredTime !== (input.preferredTime ?? null)) throw conflict("This submission was already used for a different request.");
    return replay;
  }
  let snapshot: Request["snapshot"];
  if (input.kind === "refill") {
    const [rx] = await db.select().from(prescriptions).where(and(eq(prescriptions.id,input.targetId),eq(prescriptions.patientId,pet.id),eq(prescriptions.practiceId,client.practiceId),isNull(prescriptions.deletedAt))).for("update");
    if (!rx) throw notFound();
    if (effectivePrescriptionStatus({status:rx.status,endDate:rx.endDate,today:formatDateInputForTimeZone(new Date(),timezone)}) !== "active" || rx.refillsRemaining < 1) throw new TRPCError({code:"PRECONDITION_FAILED",message:"This prescription is not eligible for an online refill request. Contact the clinic."});
    snapshot = {updatedAt:rx.updatedAt.toISOString(),status:rx.status};
  } else {
    await takeAppointmentSchedulingLock(db as Database,client.practiceId);
    const [appt] = await db.select().from(appointments).where(and(eq(appointments.id,input.targetId),eq(appointments.practiceId,client.practiceId),eq(appointments.patientId,pet.id),eq(appointments.clientId,client.id),isNull(appointments.deletedAt))).for("update");
    if (!appt) throw notFound();
    const reason = appointmentRequestEligibility(appt.status,appt.startTime);
    if (reason) throw new TRPCError({code:"PRECONDITION_FAILED",message:reason});
    snapshot = {updatedAt:appt.updatedAt.toISOString(),status:appt.status,startTime:appt.startTime.toISOString(),endTime:appt.endTime.toISOString()};
    if (input.kind === "reschedule" && (!input.preferredDate || !input.preferredTime || !timezone || (dateTimeLocalInputUtcInstant(`${input.preferredDate}T${input.preferredTime}`,timezone)?.getTime() ?? 0) <= Date.now())) throw new TRPCError({code:"BAD_REQUEST",message:"Choose a future preferred date and time. The clinic will confirm availability."});
  }
  const [pending] = await db.select({id:ownerRequests.id}).from(ownerRequests).where(and(eq(ownerRequests.practiceId,client.practiceId),eq(ownerRequests.state,"pending"),input.kind === "refill" ? eq(ownerRequests.prescriptionId,input.targetId) : eq(ownerRequests.appointmentId,input.targetId))).limit(1);
  if (pending) throw conflict("A request for this appointment or prescription is already awaiting review.");
  const [request] = await db.insert(ownerRequests).values({practiceId:client.practiceId,clientId:client.id,patientId:pet.id,kind:input.kind,appointmentId:input.kind === "refill" ? null : input.targetId,prescriptionId:input.kind === "refill" ? input.targetId : null,operationId:input.operationId,reason:input.reason,snapshot,preferredDate:input.preferredDate,preferredTime:input.preferredTime}).returning();
  return request!;
}

export async function lockOwnerRequest(db: Db, practiceId: string, id: string, target: {kind: Request["kind"]; id: string; patientId: string | null; clientId?: string | null; updatedAt: Date; status: string}) {
  const [request] = await db.select().from(ownerRequests).where(and(eq(ownerRequests.id,id),eq(ownerRequests.practiceId,practiceId))).for("update");
  if (!request || request.kind !== target.kind || request.patientId !== target.patientId || (request.appointmentId ?? request.prescriptionId) !== target.id || (target.clientId !== undefined && request.clientId !== target.clientId)) throw notFound();
  const [pet] = await db.select({id:patients.id}).from(patients).where(and(eq(patients.id,request.patientId),eq(patients.practiceId,practiceId),eq(patients.clientId,request.clientId),eq(patients.status,"active"),isNull(patients.deletedAt))).limit(1);
  if (!pet) throw notFound();
  if (request.state === "declined") throw conflict("This request was already declined.");
  if (request.state === "pending" && (request.snapshot.updatedAt !== target.updatedAt.toISOString() || request.snapshot.status !== target.status)) throw conflict("The appointment or prescription changed after this request. Decline this outdated request with an explanation so the owner can submit a new one.");
  return request;
}

export async function acceptOwnerRequest(db: Db, request: Request, actorId: string, note: string, result: NonNullable<Request["result"]>) {
  const [saved] = await db.update(ownerRequests).set({state:"accepted",decidedAt:new Date(),decidedBy:actorId,decisionNote:note,result}).where(and(eq(ownerRequests.id,request.id),eq(ownerRequests.practiceId,request.practiceId),eq(ownerRequests.state,"pending"))).returning();
  if (!saved) throw conflict();
  return saved;
}

export function assertOwnerRequestReplay(request: Request, decisionInput: Record<string,string|null>) {
  const actual = request.result?.decisionInput ?? {};
  if (Object.keys(actual).length !== Object.keys(decisionInput).length || Object.entries(decisionInput).some(([key,value])=>actual[key] !== value)) throw conflict("This request was already accepted with a different decision. Refresh its result.");
}
