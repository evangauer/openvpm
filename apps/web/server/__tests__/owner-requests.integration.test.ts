import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { describe, expect, it, vi } from "vitest";
import * as schema from "../../../../packages/db/schema/index";

vi.mock("@/lib/rate-limit",()=>({rateLimit:vi.fn(async()=>({success:true}))}));
vi.mock("@/lib/audit",()=>({recordAuditLog:vi.fn(async()=>undefined)}));
const mocks = vi.hoisted(()=>({webhook:vi.fn(async()=>undefined)}));
vi.mock("@/lib/webhook-dispatcher",()=>({dispatchWebhookEvent:mocks.webhook}));
const run = process.env.OWNER_REQUEST_DB_INTEGRATION === "1" ? describe.sequential : describe.skip;
run("persisted owner requests with real PostgreSQL and RLS",()=>{
  it("isolates households, applies staff decisions once, rejects stale changes and preserves immutable evidence",async()=>{
    const adminUrl=process.env.DATABASE_URL!;
    if (!adminUrl || !["127.0.0.1","localhost","::1"].includes(new URL(adminUrl).hostname)) throw new Error("Disposable loopback PostgreSQL required");
    const password=process.env.OPENPIMS_APP_DB_PASSWORD;
    if (!password) throw new Error("OPENPIMS_APP_DB_PASSWORD required");
    const name=`openpims_owner_requests_${randomUUID().replaceAll("-","")}`;
    const admin=postgres(adminUrl,{max:1});
    const url=new URL(adminUrl);url.pathname=`/${name}`;url.search="";
    const appUrl=new URL(url);appUrl.username="openpims_app";appUrl.password=password;
    let ownerSql:ReturnType<typeof postgres>|undefined,appSql:ReturnType<typeof postgres>|undefined;
    const originalUrl=process.env.DATABASE_URL;
    try {
      await admin.unsafe(`create database "${name}"`);
      for (const task of ["db:migrate","db:rls"]) execFileSync("pnpm",["--filter","@openpims/db",task],{cwd:resolve(process.cwd(),"../.."),env:{...process.env,DATABASE_URL:url.toString()},stdio:"pipe"});
      ownerSql=postgres(url.toString(),{max:1});appSql=postgres(appUrl.toString(),{max:8});
      const db=drizzle(ownerSql,{schema}),appDb=drizzle(appSql,{schema});
      process.env.DATABASE_URL=appUrl.toString();
      const [{portalRouter},{appointmentsRouter},{recordsRouter},{ownerRequestsRouter}]=await Promise.all([import("../routers/portal"),import("../routers/appointments"),import("../routers/records"),import("../routers/owner-requests")]);
      const practiceId=randomUUID(), otherPractice=randomUUID(),clientId=randomUUID(),otherClient=randomUUID(),vetId=randomUUID(),deskId=randomUUID(),locationId=randomUUID();
      const pet1=randomUUID(),pet2=randomUUID(),otherPet=randomUUID();
      await db.insert(schema.practices).values([{id:practiceId,name:"Fictional request clinic",timezone:"America/New_York"},{id:otherPractice,name:"Other fictional clinic"}]);
      await db.insert(schema.users).values([{id:vetId,practiceId,email:`${vetId}@example.invalid`,passwordHash:"not-a-login",name:"Fictional veterinarian",role:"veterinarian"},{id:deskId,practiceId,email:`${deskId}@example.invalid`,passwordHash:"not-a-login",name:"Fictional receptionist",role:"front_desk"}]);
      await db.insert(schema.locations).values({id:locationId,practiceId,name:"Fictional clinic",isPrimary:true});
      await db.insert(schema.clients).values([{id:clientId,practiceId,firstName:"First",lastName:"Household"},{id:otherClient,practiceId,firstName:"Other",lastName:"Household"}]);
      await db.insert(schema.patients).values([{id:pet1,practiceId,clientId,name:"Maple",species:"canine"},{id:pet2,practiceId,clientId,name:"Juniper",species:"feline"},{id:otherPet,practiceId,clientId:otherClient,name:"Other pet",species:"canine"}]);
      const owner=(client=clientId)=>portalRouter.createCaller({db:appDb,portalClient:{id:client,practiceId},portalSessionId:randomUUID(),ip:"127.0.0.1"} as never);
      const context=(role:"veterinarian"|"front_desk"="veterinarian")=>({db:appDb,session:{user:{id:role === "veterinarian" ? vetId : deskId,practiceId,role,name:"Fictional reviewer",email:`${vetId}@example.invalid`}}}) as never;
      const staff=appointmentsRouter.createCaller(context());
      const requests=ownerRequestsRouter.createCaller(context());
      const future=new Date(Date.now()+10*86_400_000);
      async function appointment(patientId=pet1,offset=0,status:"scheduled"|"confirmed"="scheduled") {
        const id=randomUUID();await db.insert(schema.appointments).values({id,practiceId,patientId,clientId,locationId,status,startTime:new Date(future.getTime()+offset*3_600_000),endTime:new Date(future.getTime()+(offset+1)*3_600_000)});return id;
      }
      const a1=await appointment(),a2=await appointment(pet2,3,"confirmed");
      const input={operationId:randomUUID(),patientId:pet1,targetId:a1,kind:"cancel" as const,reason:"Family needs to cancel"};
      await expect(owner(otherClient).submitOwnerRequest(input)).rejects.toMatchObject({code:"NOT_FOUND"});
      await expect(owner().submitOwnerRequest({...input,patientId:pet2})).rejects.toMatchObject({code:"NOT_FOUND"});
      const duplicate=await Promise.all([owner().submitOwnerRequest(input),owner().submitOwnerRequest(input)]);
      expect(duplicate[0].id).toBe(duplicate[1].id);
      await expect(owner().submitOwnerRequest({...input,reason:"Changed replay payload"})).rejects.toMatchObject({code:"CONFLICT"});
      await expect(owner().submitOwnerRequest({...input,operationId:randomUUID()})).rejects.toMatchObject({code:"CONFLICT"});
      expect(await owner(otherClient).getOwnerRequests({})).toEqual([]);
      expect((await owner().getOwnerRequests({}))[0]!.patientName).toBe("Maple");
      const cancelId=duplicate[0].id;
      const cancellation=await Promise.all([staff.updateStatus({id:a1,status:"cancelled",ownerRequestId:cancelId}),staff.updateStatus({id:a1,status:"cancelled",ownerRequestId:cancelId})]);
      expect(cancellation.every(x=>x.status === "cancelled")).toBe(true);
      expect(mocks.webhook.mock.calls.filter((args:unknown[])=>args[1] === "appointment.cancelled")).toHaveLength(1);
      expect((await owner().getOwnerRequests({}))[0]!.request.state).toBe("accepted");
      await expect(staff.updateStatus({id:a2,status:"cancelled",ownerRequestId:cancelId})).rejects.toMatchObject({code:"NOT_FOUND"});
      const move=await owner().submitOwnerRequest({operationId:randomUUID(),patientId:pet2,targetId:a2,kind:"reschedule",reason:"Owner prefers a later visit",preferredDate:future.toISOString().slice(0,10),preferredTime:"16:00"});
      const newStart=new Date(future.getTime()+8*3_600_000),newEnd=new Date(future.getTime()+9*3_600_000);
      await expect(owner().submitOwnerRequest({operationId:randomUUID(),patientId:pet1,targetId:await appointment(pet1,40),kind:"reschedule",reason:"Preference is already past",preferredDate:"2020-01-01",preferredTime:"09:00"})).rejects.toMatchObject({code:"BAD_REQUEST"});
      const moveInput={id:a2,ownerRequestId:move.id,startTime:newStart.toISOString(),endTime:newEnd.toISOString()};
      // Fault injection proves the appointment update rolls back if recording its decision fails.
      await ownerSql.unsafe(`create function fail_request_decision() returns trigger language plpgsql as $$ begin if NEW.id = '${move.id}' and NEW.state = 'accepted' then raise exception 'synthetic decision failure'; end if; return NEW; end; $$; create trigger test_decision_failure before update on owner_requests for each row execute function fail_request_decision();`);
      await expect(staff.reschedule(moveInput)).rejects.toThrow();
      expect((await db.select().from(schema.appointments).where(eq(schema.appointments.id,a2)))[0]!.status).toBe("confirmed");
      expect((await db.select().from(schema.appointments).where(eq(schema.appointments.id,a2)))[0]!.startTime.getTime()).toBe(future.getTime()+3*3_600_000);
      await ownerSql.unsafe("drop trigger test_decision_failure on owner_requests; drop function fail_request_decision();");
      const moved=await staff.reschedule(moveInput);
      expect(moved.status).toBe("scheduled");expect(moved.confirmationRequired).toBe(true);
      expect((await staff.getById({id:a2})).isClientRequest).toBe(true);
      expect((await owner().getAppointments({})).find(x=>x.id===a2)?.isClientRequest).toBe(true);
      await expect(staff.updateStatus({id:a2,status:"checked_in"})).rejects.toMatchObject({code:"PRECONDITION_FAILED",message:"Confirm this owner request and record the owner's agreement before check-in."});
      expect((await staff.reschedule(moveInput)).confirmationRequired).toBe(true);
      await expect(staff.reschedule({...moveInput,doctorId:null})).rejects.toMatchObject({code:"CONFLICT"});
      await expect(staff.reschedule({...moveInput,startTime:new Date(newStart.getTime()+60_000).toISOString()})).rejects.toMatchObject({code:"CONFLICT"});
      const staleId=await appointment(pet1,14);
      const stale=await owner().submitOwnerRequest({...input,targetId:staleId,operationId:randomUUID()});
      await staff.reschedule({id:staleId,startTime:new Date(future.getTime()+20*3_600_000).toISOString(),endTime:new Date(future.getTime()+21*3_600_000).toISOString()});
      await expect(staff.updateStatus({id:staleId,status:"cancelled",ownerRequestId:stale.id})).rejects.toMatchObject({code:"CONFLICT"});
      await requests.decline({id:stale.id,note:"Appointment changed; please review the new time."});
      expect((await owner().getOwnerRequests({})).find(x=>x.request.id===stale.id)!.request.state).toBe("declined");
      const soonId=await appointment(pet1,30);
      await db.update(schema.appointments).set({startTime:new Date(Date.now()+3_600_000),endTime:new Date(Date.now()+7_200_000)}).where(eq(schema.appointments.id,soonId));
      await expect(owner().submitOwnerRequest({...input,targetId:soonId,operationId:randomUUID()})).rejects.toMatchObject({code:"PRECONDITION_FAILED"});
      const productId=randomUUID(),rxId=randomUUID();
      await db.insert(schema.products).values({id:productId,practiceId,locationId,name:"Fictional medicine",unitPrice:"12.00",stockQuantity:20,inventoryTracked:true});
      await db.insert(schema.prescriptions).values({id:rxId,practiceId,patientId:pet2,medicationName:"Fictional medicine",dosage:"Existing clinician directions",frequency:"Existing clinician directions",productId,quantity:2,refillsRemaining:2,prescribedBy:vetId,startDate:"2026-01-01",status:"active"});
      await db.insert(schema.prescriptionEvents).values({practiceId,prescriptionId:rxId,patientId:pet2,productId,quantity:2,eventType:"created",statusBefore:null,statusAfter:"active",refillsBefore:null,refillsAfter:2,actorId:vetId,actorName:"Fictional veterinarian"});
      const refill=await owner().submitOwnerRequest({operationId:randomUUID(),patientId:pet2,targetId:rxId,kind:"refill",reason:"Please review a refill request"});
      expect((await db.select().from(schema.products).where(eq(schema.products.id,productId)))[0]!.stockQuantity).toBe(20);
      const refillInput={id:rxId,operationId:refill.id,ownerRequestId:refill.id,note:"Reviewed the current prescription and eligibility."};
      await expect(recordsRouter.createCaller(context("front_desk")).recordPrescriptionRefill(refillInput)).rejects.toMatchObject({code:"FORBIDDEN"});
      await expect(ownerRequestsRouter.createCaller(context("front_desk")).decline({id:refill.id,note:"Not approved"})).rejects.toMatchObject({code:"FORBIDDEN"});
      const refillResults=await Promise.all([recordsRouter.createCaller(context()).recordPrescriptionRefill(refillInput),recordsRouter.createCaller(context()).recordPrescriptionRefill(refillInput)]);
      expect(refillResults.filter(x=>x.replayed)).toHaveLength(1);
      expect((await db.select().from(schema.prescriptions).where(eq(schema.prescriptions.id,rxId)))[0]!.refillsRemaining).toBe(1);
      expect((await db.select().from(schema.products).where(eq(schema.products.id,productId)))[0]!.stockQuantity).toBe(18);
      expect((await db.select().from(schema.prescriptionEvents).where(eq(schema.prescriptionEvents.prescriptionId,rxId)))).toHaveLength(2);
      const savedRefill=(await owner().getOwnerRequests({})).find(x=>x.request.id===refill.id)!;
      expect(savedRefill.patientName).toBe("Juniper");expect(savedRefill.request.result?.prescriptionEventId).toBe(refillResults[0].event.id);
      // Direct app-role attempts cannot rewrite original text or a completed decision.
      async function scoped(fn:(tx:any)=>Promise<unknown>) {return appDb.transaction(async tx=>{await tx.execute(sql`select set_config('app.current_practice_id',${practiceId},true)`);return fn(tx);});}
      await expect(scoped(tx=>tx.update(schema.ownerRequests).set({reason:"Rewritten owner statement"}).where(eq(schema.ownerRequests.id,stale.id)))).rejects.toThrow();
      await expect(scoped(tx=>tx.delete(schema.ownerRequests).where(eq(schema.ownerRequests.id,stale.id)))).rejects.toThrow();
      const intakeId=randomUUID();
      await db.insert(schema.bookingIntakeSubmissions).values({id:intakeId,practiceId,clientId,patientId:pet2,appointmentId:a2,channel:"portal",ownerReason:"Original reason",answers:[{key:"allergies",label:"Allergies",answer:"Owner reported none",required:true}]});
      await expect(scoped(tx=>tx.update(schema.bookingIntakeSubmissions).set({ownerReason:"changed"}).where(eq(schema.bookingIntakeSubmissions.id,intakeId)))).rejects.toThrow();
      await expect(scoped(tx=>tx.update(schema.bookingIntakeSubmissions).set({reviewedAt:new Date(),reviewedBy:deskId}).where(eq(schema.bookingIntakeSubmissions.id,intakeId)))).rejects.toThrow();
      await staff.reviewIntake({submissionId:intakeId,appointmentId:a2,patientId:pet2});
      await expect(scoped(tx=>tx.update(schema.bookingIntakeSubmissions).set({reviewedAt:null,reviewedBy:null}).where(eq(schema.bookingIntakeSubmissions.id,intakeId)))).rejects.toThrow();
      const reviewed=await staff.getIntake({appointmentId:a2,patientId:pet2});
      expect(reviewed?.submission.ownerReason).toBe("Original reason");expect(reviewed?.patientName).toBe("Juniper");
      expect(await staff.getIntake({appointmentId:a2,patientId:pet1})).toBeNull();
      await appDb.transaction(async tx=>{await tx.execute(sql`select set_config('app.current_practice_id',${otherPractice},true)`);expect(await tx.select().from(schema.ownerRequests)).toEqual([]);expect(await tx.select().from(schema.bookingIntakeSubmissions)).toEqual([]);});
      // Preserve historical attribution even after a reviewer has left the clinic.
      await db.update(schema.users).set({role:"viewer",deletedAt:new Date()}).where(eq(schema.users.id,vetId));
      const {exportPracticeData,restorePracticeData,validatePracticeExportRestore,summarizePracticeExport}=await import("@/lib/backup/export");
      const backup=await exportPracticeData(db,practiceId,new Date().toISOString());
      expect(backup.formatVersion).toBe(10);
      expect(validatePracticeExportRestore(backup)).toMatchObject({valid:true});
      expect((backup.ownerRequests as unknown[])).toHaveLength(4);
      const malicious=structuredClone(backup) as any;
      malicious.ownerRequests[0].patientId=otherPet;
      expect(validatePracticeExportRestore(malicious).valid).toBe(false);
      const missing=structuredClone(backup) as any;delete missing.ownerRequests;
      expect(summarizePracticeExport(missing).missingSections).toContain("ownerRequests");
      const legacy=structuredClone(backup) as any;legacy.formatVersion=9;delete legacy.ownerRequests;delete legacy.bookingIntakeSubmissions;delete legacy.counts.ownerRequests;delete legacy.counts.bookingIntakeSubmissions;
      expect(validatePracticeExportRestore(legacy)).toMatchObject({valid:true});
      const restoreName=`${name}_restore`;
      const restoreUrl=new URL(url);restoreUrl.pathname=`/${restoreName}`;
      await admin.unsafe(`create database "${restoreName}"`);
      let restoreSql:ReturnType<typeof postgres>|undefined;
      try {
        for (const task of ["db:migrate","db:rls"]) execFileSync("pnpm",["--filter","@openpims/db",task],{cwd:resolve(process.cwd(),"../.."),env:{...process.env,DATABASE_URL:restoreUrl.toString()},stdio:"pipe"});
        restoreSql=postgres(restoreUrl.toString(),{max:2});const restoreDb=drizzle(restoreSql,{schema});
        await restoreDb.insert(schema.practices).values({id:practiceId,name:"Restored fictional clinic",timezone:"America/New_York"});
        const restored=await restorePracticeData(restoreDb,practiceId,JSON.parse(JSON.stringify(backup)),{allowOwnerLegalEvidenceRestore:true});
        expect(restored.restored.ownerRequests).toBe(4);expect(restored.restored.bookingIntakeSubmissions).toBe(1);
        const roundtrip=await exportPracticeData(restoreDb,practiceId,new Date().toISOString());
        const sorted=(rows:unknown[])=>JSON.parse(JSON.stringify(rows)).sort((a:any,b:any)=>a.id.localeCompare(b.id));
        expect(sorted(roundtrip.ownerRequests as unknown[])).toEqual(sorted(backup.ownerRequests as unknown[]));
        expect(sorted(roundtrip.bookingIntakeSubmissions as unknown[])).toEqual(sorted(backup.bookingIntakeSubmissions as unknown[]));
        expect((await restoreDb.select().from(schema.users).where(eq(schema.users.id,vetId)))[0]!.role).toBe("viewer");
      } finally {await restoreSql?.end();await admin.unsafe(`drop database if exists "${restoreName}" with (force)`);}

    } finally {
      process.env.DATABASE_URL=originalUrl;
      await appSql?.end();await ownerSql?.end();await admin.unsafe(`drop database if exists "${name}" with (force)`);await admin.end();
    }
  },120_000);
});
