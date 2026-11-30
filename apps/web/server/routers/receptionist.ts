import { z } from "zod";
import { TRPCError } from "@trpc/server";
import { and, asc, desc, eq, isNull, sql } from "drizzle-orm";
import { locations, practices, receptionistCalls, receptionistConfigs, receptionistEvents } from "@openpims/db";
import { DEFAULT_RECEPTIONIST_CONFIG, receptionistConfigSchema, receptionistEventSchema } from "@openpims/receptionist";
import { createRouter, protectedProcedure, requireRole } from "../trpc";
import { billingEnforced } from "@/lib/billing/plans";
import { admissionReason, practiceUsage } from "@/lib/receptionist/service";
import { phoneBindings } from "@/lib/receptionist/policy";

const staff = protectedProcedure.use(requireRole("admin", "veterinarian", "technician", "front_desk"));
const admin = protectedProcedure.use(requireRole("admin"));
const locationInput = z.object({ locationId: z.string().uuid() }).strict();
const callInput = z.object({ id: z.string().uuid() }).strict();
const notFound = () => new TRPCError({ code: "NOT_FOUND", message: "Receptionist record not found." });
const reasonMessages: Record<string, string> = {
  deployment_disabled: "Receptionist calls are not enabled on this installation.",
  service_not_configured: "The receptionist service needs to be configured by your hosting administrator.",
  recovery_hold: "Receptionist calls are paused while this practice is in protected data review.",
  practice_unavailable: "This practice is unavailable.",
  voice_allowance_not_configured: "Hosted voice allowance is not configured. Calls remain paused; no overage charges are enabled.",
  billing_setup_required: "Add a card to your active trial before using the receptionist.",
  subscription_inactive: "An active hosted subscription is required for receptionist calls.",
  number_not_configured: "Connect a practice phone number through your hosting administrator before enabling calls.",
};

// Explicit projection: never expose lease hashes, worker ownership or internal event identifiers to a browser.
const publicCall = {
  id: receptionistCalls.id, locationId: receptionistCalls.locationId,
  callerNumber: receptionistCalls.callerNumber, calledNumber: receptionistCalls.calledNumber,
  status: receptionistCalls.status, terminalReason: receptionistCalls.terminalReason,
  startedAt: receptionistCalls.startedAt, endedAt: receptionistCalls.endedAt,
  durationSeconds: receptionistCalls.durationSeconds, usageVerified: receptionistCalls.usageVerified,
  handledAt: receptionistCalls.handledAt,
};
const publicConfig = {
  locationId: receptionistConfigs.locationId, enabled: receptionistConfigs.enabled,
  greeting: receptionistConfigs.greeting, instructions: receptionistConfigs.instructions,
  hours: receptionistConfigs.hours, transferNumber: receptionistConfigs.transferNumber,
  voice: receptionistConfigs.voice, maxCallSeconds: receptionistConfigs.maxCallSeconds,
  maxConcurrentCalls: receptionistConfigs.maxConcurrentCalls,
};

export const receptionistRouter = createRouter({
  availability: staff.query(async ({ ctx }) => {
    const reason = await admissionReason(ctx.db, ctx.practiceId);
    const bound = phoneBindings().some((binding) => binding.practiceId === ctx.practiceId);
    const effectiveReason = reason ?? (bound ? null : "number_not_configured");
    const [enabled] = await ctx.db.select({ id: receptionistConfigs.id }).from(receptionistConfigs).where(and(eq(receptionistConfigs.practiceId, ctx.practiceId), eq(receptionistConfigs.enabled, true), isNull(receptionistConfigs.deletedAt))).limit(1);
    const { activeCount, ...usage } = await practiceUsage(ctx.db, ctx.practiceId);
    return {
      available: true, canManage: ctx.user.role === "admin", mode: billingEnforced() ? "hosted" as const : "self_hosted" as const,
      configured: effectiveReason === null, enabled: Boolean(enabled), reason: effectiveReason,
      message: effectiveReason ? reasonMessages[effectiveReason] ?? "Receptionist setup is incomplete." : null,
      usage, activeCalls: activeCount,
    };
  }),
  listLocations: staff.query(({ ctx }) => ctx.db.select({ id: locations.id, name: locations.name, isPrimary: locations.isPrimary }).from(locations).where(and(eq(locations.practiceId, ctx.practiceId), isNull(locations.deletedAt))).orderBy(desc(locations.isPrimary), asc(locations.name))),
  getConfig: admin.input(locationInput).query(async ({ ctx, input }) => {
    const [location] = await ctx.db.select({ name: locations.name }).from(locations).where(and(eq(locations.id, input.locationId), eq(locations.practiceId, ctx.practiceId), isNull(locations.deletedAt))).limit(1);
    const [practice] = await ctx.db.select({ name: practices.name, timezone: practices.timezone }).from(practices).where(and(eq(practices.id, ctx.practiceId), isNull(practices.deletedAt))).limit(1);
    if (!location || !practice) throw notFound();
    const [config] = await ctx.db.select(publicConfig).from(receptionistConfigs).where(and(eq(receptionistConfigs.practiceId, ctx.practiceId), eq(receptionistConfigs.locationId, input.locationId), isNull(receptionistConfigs.deletedAt))).limit(1);
    return { config: receptionistConfigSchema.parse(config ?? { ...DEFAULT_RECEPTIONIST_CONFIG, locationId: input.locationId }), phoneNumbers: phoneBindings().filter((binding) => binding.practiceId === ctx.practiceId && binding.locationId === input.locationId).map((binding) => binding.phoneNumber), practiceName: practice.name, locationName: location.name, timezone: practice.timezone };
  }),
  saveConfig: admin.input(receptionistConfigSchema).mutation(async ({ ctx, input }) => {
    const [location] = await ctx.db.select({ id: locations.id }).from(locations).where(and(eq(locations.id, input.locationId), eq(locations.practiceId, ctx.practiceId), isNull(locations.deletedAt))).limit(1);
    if (!location) throw notFound();
    if (input.enabled) {
      const reason = await admissionReason(ctx.db, ctx.practiceId);
      if (reason) throw new TRPCError({ code: "PRECONDITION_FAILED", message: reasonMessages[reason] ?? "Receptionist calls are unavailable." });
      const lines = phoneBindings().filter((binding) => binding.practiceId === ctx.practiceId && binding.locationId === input.locationId);
      if (!lines.length) throw new TRPCError({ code: "PRECONDITION_FAILED", message: reasonMessages.number_not_configured });
      if (lines.some((line) => line.phoneNumber === input.transferNumber)) throw new TRPCError({ code: "BAD_REQUEST", message: "The transfer destination must differ from the receptionist number." });
    }
    const [config] = await ctx.db.insert(receptionistConfigs).values({ ...input, practiceId: ctx.practiceId }).onConflictDoUpdate({ target: [receptionistConfigs.practiceId, receptionistConfigs.locationId], set: { ...input, deletedAt: null, updatedAt: new Date() } }).returning(publicConfig);
    return receptionistConfigSchema.parse(config!);
  }),
  listCalls: staff.input(z.object({ status: z.enum(["open", "handled"]).optional(), limit: z.number().int().min(1).max(100).default(25), offset: z.number().int().min(0).max(100000).default(0) }).default({ limit: 25, offset: 0 })).query(async ({ ctx, input }) => {
    const where = and(eq(receptionistCalls.practiceId, ctx.practiceId), isNull(receptionistCalls.deletedAt), input.status === "open" ? isNull(receptionistCalls.handledAt) : input.status === "handled" ? sql`${receptionistCalls.handledAt} is not null` : undefined);
    const items = await ctx.db.select({ ...publicCall, locationName: locations.name, messageCount: sql<number>`(select count(*)::int from ${receptionistEvents} where ${receptionistEvents.callId} = ${receptionistCalls.id} and ${receptionistEvents.practiceId} = ${ctx.practiceId} and ${receptionistEvents.deletedAt} is null and ${receptionistEvents.type} in ('message','appointment_request'))` }).from(receptionistCalls).innerJoin(locations, and(eq(locations.id, receptionistCalls.locationId), eq(locations.practiceId, ctx.practiceId))).where(where).orderBy(desc(receptionistCalls.startedAt), desc(receptionistCalls.id)).limit(input.limit).offset(input.offset);
    const [count] = await ctx.db.select({ total: sql<number>`count(*)::int` }).from(receptionistCalls).where(where);
    return { items, total: Number(count?.total ?? 0) };
  }),
  getCall: staff.input(callInput).query(async ({ ctx, input }) => {
    const [call] = await ctx.db.select({ ...publicCall, locationName: locations.name }).from(receptionistCalls).innerJoin(locations, and(eq(locations.id, receptionistCalls.locationId), eq(locations.practiceId, ctx.practiceId))).where(and(eq(receptionistCalls.id, input.id), eq(receptionistCalls.practiceId, ctx.practiceId), isNull(receptionistCalls.deletedAt))).limit(1);
    if (!call) throw notFound();
    const rows = await ctx.db.select({ id: receptionistEvents.id, createdAt: receptionistEvents.createdAt, sequence: receptionistEvents.sequence, payload: receptionistEvents.payload }).from(receptionistEvents).where(and(eq(receptionistEvents.practiceId, ctx.practiceId), eq(receptionistEvents.callId, call.id), isNull(receptionistEvents.deletedAt))).orderBy(asc(receptionistEvents.sequence));
    const events = rows.map((row) => ({ id: row.id, createdAt: row.createdAt, sequence: row.sequence, event: receptionistEventSchema.parse(row.payload) }));
    return { call, events };
  }),
  markHandled: staff.input(callInput.extend({ handled: z.boolean() })).mutation(async ({ ctx, input }) => {
    const [row] = await ctx.db.update(receptionistCalls).set({ handledAt: input.handled ? new Date() : null }).where(and(eq(receptionistCalls.id, input.id), eq(receptionistCalls.practiceId, ctx.practiceId), isNull(receptionistCalls.deletedAt), input.handled ? eq(receptionistCalls.status, "ended") : undefined)).returning({ id: receptionistCalls.id });
    if (!row) throw notFound();
    return row;
  }),
});
