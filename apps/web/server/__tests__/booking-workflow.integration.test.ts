import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { describe, expect, it, vi } from "vitest";
import * as schema from "../../../../packages/db/schema/index";
import { disposableClinic } from "./helpers/disposable-clinic";
import { appointmentDisplayStatus } from "@/lib/scheduling/appointment-status";

vi.mock("@/lib/rate-limit", () => ({ rateLimit: vi.fn(async () => ({ success: true })) }));
vi.mock("@/lib/webhook-dispatcher", () => ({ dispatchWebhookEvent: vi.fn() }));
const run = process.env.BOOKING_WORKFLOW_DB_INTEGRATION === "1" ? describe.sequential : describe.skip;

run("public and owner booking with persisted intake and provider readiness", () => {
  it("uses one live policy, retains request identity and confirms only ready providers", async () => {
    const f = await disposableClinic();
    const originalDatabaseUrl = process.env.DATABASE_URL;
    process.env.DATABASE_URL = f.appUrl;
    try {
      const [practice, otherPractice] = await f.ownerDb.insert(schema.practices).values([
        { name: "Synthetic booking clinic", timezone: "UTC" }, { name: "Other synthetic clinic", timezone: "UTC" },
      ]).returning();
      const [doctor, desk, foreignDoctor] = await f.ownerDb.insert(schema.users).values([
        { practiceId: practice!.id, email: "booking-vet@example.invalid", passwordHash: "not-a-login", name: "Synthetic Vet", role: "veterinarian" as const, isVeterinarian: true },
        { practiceId: practice!.id, email: "booking-desk@example.invalid", passwordHash: "not-a-login", name: "Synthetic Desk", role: "front_desk" as const },
        { practiceId: otherPractice!.id, email: "booking-other@example.invalid", passwordHash: "not-a-login", name: "Other Vet", role: "admin" as const, isVeterinarian: true },
      ]).returning();
      const [location, secondLocation] = await f.ownerDb.insert(schema.locations).values([
        { practiceId: practice!.id, name: "Synthetic main", isPrimary: true }, { practiceId: practice!.id, name: "Synthetic second" },
      ]).returning();
      const [room] = await f.ownerDb.insert(schema.rooms).values({ practiceId: practice!.id, locationId: secondLocation!.id, name: "Other location room" }).returning();
      const [client, otherClient] = await f.ownerDb.insert(schema.clients).values([
        { practiceId: practice!.id, firstName: "Casey", lastName: "Fictional" }, { practiceId: practice!.id, firstName: "Other", lastName: "Household" },
      ]).returning();
      const [maple, juniper, otherPet] = await f.ownerDb.insert(schema.patients).values([
        { practiceId: practice!.id, clientId: client!.id, name: "Maple Fictional", species: "canine" as const },
        { practiceId: practice!.id, clientId: client!.id, name: "Juniper Fictional", species: "feline" as const },
        { practiceId: practice!.id, clientId: otherClient!.id, name: "Other Pet", species: "canine" as const },
      ]).returning();
      const [type, disabledType, optionalType] = await f.ownerDb.insert(schema.appointmentTypes).values([
        { practiceId: practice!.id, name: "Consultation", durationMinutes: 30, requiresDoctor: 1 },
        { practiceId: practice!.id, name: "Surgery", durationMinutes: 30, requiresDoctor: 1 },
        { practiceId: practice!.id, name: "Nurse visit", durationMinutes: 30, requiresDoctor: 0 },
      ]).returning();
      const config = { hours: Array(7).fill({ open: "08:00", close: "18:00" }), leadTimeMinutes: 0, bookingWindowDays: 30, bookableTypeIds: [type!.id, optionalType!.id], intakeFieldKeys: ["currentMedications", "allergies"], requiredIntakeFieldKeys: ["allergies"] };
      const [page] = await f.ownerDb.insert(schema.bookingPages).values({ practiceId: practice!.id, slug: "fictional-booking", published: true, config }).returning();
      const date = new Date(Date.now() + 2 * 86400000).toISOString().slice(0, 10);
      await f.ownerDb.insert(schema.staffSchedules).values({ practiceId: practice!.id, userId: doctor!.id, locationId: location!.id, dayOfWeek: new Date(date + "T12:00:00Z").getUTCDay(), startTime: "08:00", endTime: "18:00" });
      const [{ portalRouter }, { bookingRouter }, { appointmentsRouter }] = await Promise.all([import("../routers/portal"), import("../routers/booking"), import("../routers/appointments")]);
      const owner = (id = client!.id) => portalRouter.createCaller({ db: f.db, portalClient: { id, practiceId: practice!.id }, portalSessionId: randomUUID(), ip: "127.0.0.1" } as never);
      const staffFor = (user = desk!) => appointmentsRouter.createCaller({ db: f.db, session: { user: { ...user, practiceId: user.practiceId } } } as never);
      const staff = staffFor(), publicBooking = bookingRouter.createCaller({ db: f.db, session: null, ip: "127.0.0.1" } as never);
      const request = { patientId: maple!.id, typeId: type!.id, locationId: location!.id, preferredDate: date, preferredTime: "10:00", reason: "Maple original concern", intake: { currentMedications: "Maple medicine", allergies: "Maple owner reports none" } };
      const publicRequest = { slug: page!.slug, typeId: type!.id, locationId: location!.id, date, time: "13:00", contact: { firstName: "Public", lastName: "Fictional", email: "public@example.invalid", phone: "5555550100" }, pet: { name: "Public Fictional", species: "canine" as const }, reason: "Public original concern", intake: { allergies: "Public owner reports none" } };
      for (const typeId of [disabledType!.id, randomUUID()]) {
        await expect(owner().requestAppointment({ ...request, typeId })).rejects.toMatchObject({ code: "NOT_FOUND" });
        await expect(publicBooking.book({ ...publicRequest, typeId })).rejects.toMatchObject({ code: "NOT_FOUND" });
      }
      await expect(owner().requestAppointment({ ...request, intake: {} })).rejects.toMatchObject({ code: "BAD_REQUEST" });
      await expect(publicBooking.book({ ...publicRequest, intake: {} })).rejects.toMatchObject({ code: "BAD_REQUEST" });
      await expect(owner().requestAppointment({ ...request, patientId: otherPet!.id })).rejects.toMatchObject({ code: "NOT_FOUND" });
      const saved = await owner().requestAppointment(request);
      expect(saved.receipt).toEqual({ patientName: maple!.name, typeName: type!.name, locationName: location!.name, preferredDate: date, preferredTime: "10:00" });
      const second = await owner().requestAppointment({ ...request, patientId: juniper!.id, preferredTime: "11:00", reason: "Juniper original concern", intake: { allergies: "Juniper reaction" } });
      const publicSaved = await publicBooking.book(publicRequest);
      expect(publicSaved.requiresConfirmation).toBe(true);
      const intakes = await f.ownerDb.select().from(schema.bookingIntakeSubmissions);
      expect(intakes).toHaveLength(3);
      const intake = intakes.find(row => row.appointmentId === saved.appointmentId)!;
      expect(intake).toMatchObject({ patientId: maple!.id, clientId: client!.id, channel: "portal", ownerReason: request.reason, reviewedAt: null });
      expect(intake.answers).toEqual([
        { key: "currentMedications", label: "Current medications or supplements", answer: "Maple medicine", required: false },
        { key: "allergies", label: "Known allergies or past reactions", answer: "Maple owner reports none", required: true },
      ]);
      expect(intake.submittedAt).toBeInstanceOf(Date);
      expect(intakes.find(row => row.appointmentId === second.appointmentId)?.answers).not.toEqual(intake.answers);
      expect(intakes.find(row => row.channel === "public")?.ownerReason).toBe(publicRequest.reason);
      await expect(staffFor(foreignDoctor!).getIntake({ appointmentId: saved.appointmentId, patientId: maple!.id })).resolves.toBeNull();
      expect((await owner(otherClient!.id).getAppointments({}))).toHaveLength(0);
      // Later note edits cannot erase the durable request provenance.
      await f.ownerDb.update(schema.appointments).set({ notes: "Staff added context" }).where(eq(schema.appointments.id, saved.appointmentId));
      async function parity(status: string) {
        const [portalRow, scheduleRow, encounter] = await Promise.all([
          owner().getAppointments({}).then(rows => rows.find(row => row.id === saved.appointmentId)),
          staff.list({ startDate: date, endDate: date }).then(rows => rows.find(row => row.id === saved.appointmentId)),
          staff.getById({ id: saved.appointmentId }),
        ]);
        for (const row of [portalRow, scheduleRow, encounter]) {
          expect(row).toMatchObject({ id: saved.appointmentId, patientId: maple!.id, status, isClientRequest: true });
          expect(appointmentDisplayStatus(row!.status, row!.isClientRequest)).toBe(status === "scheduled" ? "Requested — awaiting confirmation" : appointmentDisplayStatus(status));
        }
      }
      await parity("scheduled");
      const confirm = { id: saved.appointmentId, status: "confirmed" as const, confirmationContactMethod: "portal" as const };
      await expect(staff.updateStatus(confirm)).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
      await f.ownerDb.update(schema.appointments).set({ doctorId: doctor!.id }).where(eq(schema.appointments.id, saved.appointmentId));
      await expect(staff.updateStatus({ id: saved.appointmentId, status: "checked_in" })).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
      const invalidTargets = [
        { setup: () => f.ownerDb.update(schema.users).set({ deletedAt: new Date() }).where(eq(schema.users.id, doctor!.id)), reset: () => f.ownerDb.update(schema.users).set({ deletedAt: null }).where(eq(schema.users.id, doctor!.id)) },
        { setup: () => f.ownerDb.update(schema.users).set({ isVeterinarian: false }).where(eq(schema.users.id, doctor!.id)), reset: () => f.ownerDb.update(schema.users).set({ isVeterinarian: true }).where(eq(schema.users.id, doctor!.id)) },
        { setup: () => f.ownerDb.update(schema.appointments).set({ doctorId: foreignDoctor!.id }).where(eq(schema.appointments.id, saved.appointmentId)), reset: () => f.ownerDb.update(schema.appointments).set({ doctorId: doctor!.id }).where(eq(schema.appointments.id, saved.appointmentId)) },
        { setup: () => f.ownerDb.update(schema.locations).set({ deletedAt: new Date() }).where(eq(schema.locations.id, location!.id)), reset: () => f.ownerDb.update(schema.locations).set({ deletedAt: null }).where(eq(schema.locations.id, location!.id)) },
        { setup: () => f.ownerDb.update(schema.appointmentTypes).set({ deletedAt: new Date() }).where(eq(schema.appointmentTypes.id, type!.id)), reset: () => f.ownerDb.update(schema.appointmentTypes).set({ deletedAt: null }).where(eq(schema.appointmentTypes.id, type!.id)) },
      ];
      const confirmationCount = async () => (await f.ownerDb.select().from(schema.communications)).filter(row => row.direction === "outbound").length;
      for (const target of invalidTargets) {
        await target.setup();
        const expected = target === invalidTargets.at(-1) ? { code: "PRECONDITION_FAILED", message: "Choose an active appointment type before confirming or checking in this appointment." } : { code: "NOT_FOUND", message: target === invalidTargets[3] ? "Location not found" : "Doctor not found" };
        await expect(staff.updateStatus(confirm)).rejects.toMatchObject(expected);
        // A confirmed fixture ensures the request-confirmation guard cannot mask
        // missing provider or location validation during check-in.
        await f.ownerDb.update(schema.appointments).set({ status: "confirmed" }).where(eq(schema.appointments.id, saved.appointmentId));
        await expect(staff.updateStatus({ id: saved.appointmentId, status: "checked_in" })).rejects.toMatchObject(expected);
        expect((await staff.getById({ id: saved.appointmentId })).status).toBe("confirmed");
        await f.ownerDb.update(schema.appointments).set({ status: "scheduled" }).where(eq(schema.appointments.id, saved.appointmentId));
        expect((await staff.getById({ id: saved.appointmentId })).status).toBe("scheduled");
        expect(await confirmationCount()).toBe(0);
        await target.reset();
      }
      // The persisted location/room composite key also rejects a mismatched room.
      await expect(f.ownerDb.update(schema.appointments).set({ roomId: room!.id }).where(eq(schema.appointments.id, saved.appointmentId))).rejects.toMatchObject({ cause: { constraint_name: "appointments_room_location_tenant_fk" } });
      // Reproduce the primary-location writer's target-first order on another
      // connection. Confirmation must not wait on an unrelated location row.
      let unlockPrimary!: () => void, primaryLocked!: () => void;
      const releasePrimary = new Promise<void>(resolve => { unlockPrimary = resolve; });
      const lockedPrimary = new Promise<void>(resolve => { primaryLocked = resolve; });
      const primarySwitch = f.owner.begin(async tx => {
        await tx.unsafe("update locations set is_primary=true where id=$1", [secondLocation!.id]);
        primaryLocked(); await releasePrimary;
        await tx.unsafe("update locations set is_primary=false where practice_id=$1 and id<>$2", [practice!.id, secondLocation!.id]);
      });
      await lockedPrimary;
      const boundedDb = new Proxy(f.db, { get(target, key, receiver) {
        if (key === "transaction") return (callback: (tx: any) => Promise<unknown>) => target.transaction(async tx => { await tx.execute(sql`set local lock_timeout = '1s'`); return callback(tx); });
        return Reflect.get(target, key, receiver);
      } });
      try {
        await appointmentsRouter.createCaller({ db: boundedDb, session: { user: desk! } } as never).updateStatus(confirm);
      } finally { unlockPrimary(); await primarySwitch; }
      await parity("confirmed");
      const communication = (await f.ownerDb.select().from(schema.communications)).find(row => row.direction === "outbound")!;
      expect(communication).toMatchObject({ channel: "portal", status: "sent" });
      expect(communication.content).not.toMatch(/phone|email/i);
      await staff.updateStatus({ id: saved.appointmentId, status: "cancelled" });
      await parity("cancelled");
      // Ordinary staff scheduling and doctor-optional visits retain their behavior.
      const [ordinary] = await f.ownerDb.insert(schema.appointments).values({ practiceId: practice!.id, clientId: client!.id, patientId: juniper!.id, locationId: location!.id, typeId: optionalType!.id, startTime: new Date(date + "T15:00:00Z"), endTime: new Date(date + "T15:30:00Z"), status: "scheduled" }).returning();
      expect((await staff.getById({ id: ordinary!.id })).isClientRequest).toBe(false);
      await staff.updateStatus({ id: ordinary!.id, status: "checked_in" });
      // Both stale paths re-read the now-disabled policy under their transaction.
      await f.ownerDb.update(schema.bookingPages).set({ config: { ...config, bookableTypeIds: [] } }).where(eq(schema.bookingPages.id, page!.id));
      await expect(owner().requestAppointment({ ...request, preferredTime: "16:00" })).rejects.toMatchObject({ code: "NOT_FOUND" });
      await expect(publicBooking.book({ ...publicRequest, time: "16:00" })).rejects.toMatchObject({ code: "NOT_FOUND" });
      await f.ownerDb.update(schema.bookingPages).set({ config }).where(eq(schema.bookingPages.id, page!.id));
      // Concurrent public/portal requests cannot both acquire the same unassigned slot.
      const races = await Promise.allSettled([owner().requestAppointment({ ...request, preferredTime: "16:00" }), publicBooking.book({ ...publicRequest, time: "16:00" })]);
      expect(races.filter(row => row.status === "fulfilled")).toHaveLength(1);
      expect((await f.ownerDb.select().from(schema.appointments).where(and(eq(schema.appointments.practiceId, practice!.id), eq(schema.appointments.startTime, new Date(date + "T16:00:00Z")))))).toHaveLength(1);
      // Public name matching must preserve species and reject ambiguous identities.
      const [matchingClient] = await f.ownerDb.insert(schema.clients).values({practiceId:practice!.id,firstName:"Same",lastName:"Name Fictional",email:"same-name@example.invalid"}).returning();
      const [dog, cat] = await f.ownerDb.insert(schema.patients).values([
        {practiceId:practice!.id,clientId:matchingClient!.id,name:"Maple",species:"canine" as const},
        {practiceId:practice!.id,clientId:matchingClient!.id,name:"Maple",species:"feline" as const},
      ]).returning();
      const sameNameRequest={...publicRequest,time:"08:00",contact:{...publicRequest.contact,email:"same-name@example.invalid"},pet:{name:"MAPLE",species:"feline" as const}};
      await publicBooking.book(sameNameRequest);
      const [catIntake]=await f.ownerDb.select().from(schema.bookingIntakeSubmissions).where(eq(schema.bookingIntakeSubmissions.patientId,cat!.id));
      expect(catIntake).toMatchObject({patientId:cat!.id,clientId:matchingClient!.id,channel:"public"});expect(catIntake!.patientId).not.toBe(dog!.id);
      await f.ownerDb.insert(schema.patients).values({practiceId:practice!.id,clientId:matchingClient!.id,name:"Maple",species:"feline"});
      const counts=async()=>({appointments:(await f.ownerDb.select().from(schema.appointments)).length,intakes:(await f.ownerDb.select().from(schema.bookingIntakeSubmissions)).length,messages:(await f.ownerDb.select().from(schema.communications)).length});
      const beforeAmbiguity=await counts();
      const neutral={code:"PRECONDITION_FAILED",message:"We couldn't place this request online. Please contact the clinic or use your secure owner portal."};
      await expect(publicBooking.book({...sameNameRequest,time:"08:30"})).rejects.toMatchObject(neutral);
      expect(await counts()).toEqual(beforeAmbiguity);
      await f.ownerDb.insert(schema.clients).values({practiceId:practice!.id,firstName:"Duplicate",lastName:"Fictional",email:"SAME-NAME@example.invalid"});
      await expect(publicBooking.book({...sameNameRequest,time:"08:30",pet:{name:"New pet",species:"canine"}})).rejects.toMatchObject(neutral);
      expect(await counts()).toEqual(beforeAmbiguity);
      // Cancelled visits still retain retrievable reviewed owner intake.
      await staffFor(doctor!).reviewIntake({appointmentId:catIntake!.appointmentId,patientId:cat!.id,submissionId:catIntake!.id});
      await staff.updateStatus({id:catIntake!.appointmentId,status:"cancelled"});
      const {patientsRouter}=await import("../routers/patients");
      const adminPatients=patientsRouter.createCaller({db:f.db,session:{user:{...doctor!,role:"admin"}}} as never);
      await expect(adminPatients.delete({id:cat!.id})).rejects.toMatchObject({code:"PRECONDITION_FAILED"});
      expect(await staff.getIntake({appointmentId:catIntake!.appointmentId,patientId:cat!.id})).toMatchObject({submission:{id:catIntake!.id,reviewedBy:doctor!.id}});
      // A decided owner request without clinical records is independently retained.
      const [requestPet]=await f.ownerDb.insert(schema.patients).values({practiceId:practice!.id,clientId:client!.id,name:"Request evidence only",species:"canine"}).returning();
      const [requestVisit]=await f.ownerDb.insert(schema.appointments).values({practiceId:practice!.id,clientId:client!.id,patientId:requestPet!.id,locationId:location!.id,startTime:new Date(date+"T17:00:00Z"),endTime:new Date(date+"T17:30:00Z"),status:"scheduled"}).returning();
      const ownerChange=await owner().submitOwnerRequest({operationId:randomUUID(),patientId:requestPet!.id,targetId:requestVisit!.id,kind:"cancel",reason:"Fictional owner cancellation"});
      await staff.updateStatus({id:requestVisit!.id,status:"cancelled",ownerRequestId:ownerChange.id});
      await expect(adminPatients.delete({id:requestPet!.id})).rejects.toMatchObject({code:"PRECONDITION_FAILED"});
      expect((await owner().getOwnerRequests({})).find(row=>row.request.id===ownerChange.id)?.request.state).toBe("accepted");
    } finally { process.env.DATABASE_URL = originalDatabaseUrl; await f.close(); }
  }, 180_000);
});
