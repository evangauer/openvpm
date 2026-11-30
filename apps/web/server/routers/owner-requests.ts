import { z } from "zod";
import { and, desc, eq, isNull } from "drizzle-orm";
import { TRPCError } from "@trpc/server";
import { ownerRequests, patients, clients, appointments, prescriptions, users, practices } from "@openpims/db";
import { createRouter, protectedProcedure, requireRole } from "../trpc";

export const ownerRequestsRouter = createRouter({
  list: protectedProcedure.input(z.object({state:z.enum(["pending","accepted","declined"]).optional(),offset:z.number().int().min(0).max(100000).default(0)}).optional()).query(async ({ctx,input}) => {
    return ctx.db.select({practiceTimezone:practices.timezone,request:ownerRequests,patientName:patients.name,clientFirstName:clients.firstName,clientLastName:clients.lastName,reviewerName:users.name,startTime:appointments.startTime,endTime:appointments.endTime,appointmentStatus:appointments.status,medicationName:prescriptions.medicationName,refillsRemaining:prescriptions.refillsRemaining})
      .from(ownerRequests)
      .innerJoin(practices,and(eq(practices.id,ownerRequests.practiceId),isNull(practices.deletedAt)))
      .innerJoin(patients,and(eq(patients.id,ownerRequests.patientId),eq(patients.practiceId,ctx.practiceId),eq(patients.clientId,ownerRequests.clientId),isNull(patients.deletedAt)))
      .innerJoin(clients,and(eq(clients.id,ownerRequests.clientId),eq(clients.practiceId,ctx.practiceId),isNull(clients.deletedAt)))
      .leftJoin(appointments,and(eq(appointments.id,ownerRequests.appointmentId),eq(appointments.practiceId,ctx.practiceId),isNull(appointments.deletedAt)))
      .leftJoin(prescriptions,and(eq(prescriptions.id,ownerRequests.prescriptionId),eq(prescriptions.practiceId,ctx.practiceId),isNull(prescriptions.deletedAt)))
      .leftJoin(users,and(eq(users.id,ownerRequests.decidedBy),eq(users.practiceId,ctx.practiceId)))
      .where(and(eq(ownerRequests.practiceId,ctx.practiceId),input?.state ? eq(ownerRequests.state,input.state) : undefined))
      .orderBy(desc(ownerRequests.submittedAt)).limit(51).offset(input?.offset ?? 0);
  }),
  decline: protectedProcedure.use(requireRole("admin","veterinarian","front_desk"))
    .input(z.object({id:z.string().guid(),note:z.string().trim().min(5).max(2000)}))
    .mutation(async ({ctx,input}) => ctx.db.transaction(async tx => {
      const [request] = await tx.select().from(ownerRequests).where(and(eq(ownerRequests.id,input.id),eq(ownerRequests.practiceId,ctx.practiceId))).for("update");
      if (!request) throw new TRPCError({code:"NOT_FOUND",message:"Request not found"});
      if (request.kind === "refill" && ctx.user.role !== "admin" && ctx.user.role !== "veterinarian") throw new TRPCError({code:"FORBIDDEN",message:"A clinician must review refill requests."});
      if (request.state === "declined" && request.decisionNote === input.note) return request;
      if (request.state !== "pending") throw new TRPCError({code:"CONFLICT",message:"This request has already been decided. Refresh to see its result."});
      const [saved] = await tx.update(ownerRequests).set({state:"declined",decidedBy:ctx.user.id,decidedAt:new Date(),decisionNote:input.note}).where(and(eq(ownerRequests.id,input.id),eq(ownerRequests.practiceId,ctx.practiceId),eq(ownerRequests.state,"pending"))).returning();
      return saved!;
    })),
});
