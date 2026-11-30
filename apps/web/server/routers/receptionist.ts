import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { TRPCError } from "@trpc/server";
import { and, asc, desc, eq, isNull, sql, type SQL } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { locations, practices, users, receptionistActivity, receptionistCalls, receptionistConfigs, receptionistEvents } from "@openpims/db";
import type { Database } from "@openpims/db/client";
import { DEFAULT_RECEPTIONIST_CONFIG, phoneNumberSchema, receptionistConfigSchema, receptionistEventSchema, receptionistTestChecksSchema } from "@openpims/receptionist";
import { createRouter, protectedProcedure, requireRole } from "../trpc";
import { billingEnforced } from "@/lib/billing/plans";
import { admissionReason, practiceUsage, serviceHealth } from "@/lib/receptionist/service";
import { canReserveCall, periodMonth, phoneBindings } from "@/lib/receptionist/policy";
import { configurationDraft, draftContentReady, phoneNumbersMatch, testSnapshotMatches } from "@/lib/receptionist/configuration";

const staff = protectedProcedure.use(requireRole("admin", "veterinarian", "technician", "front_desk"));
const admin = protectedProcedure.use(requireRole("admin"));
const locationInput = z.object({ locationId: z.string().uuid() }).strict();
const revisionInput = locationInput.extend({ expectedRevision: z.number().int().positive() });
const callInput = z.object({ id: z.string().uuid() }).strict();
const notFound = () => new TRPCError({ code: "NOT_FOUND", message: "Receptionist record not found." });
const conflict = () => new TRPCError({ code: "CONFLICT", message: "Settings changed in another session. Reload before saving or publishing." });
const configWhere = (practiceId: string, locationId: string) => and(eq(receptionistConfigs.practiceId, practiceId), eq(receptionistConfigs.locationId, locationId), isNull(receptionistConfigs.deletedAt));
const callWhere = (practiceId: string, id?: string) => and(eq(receptionistCalls.practiceId, practiceId), isNull(receptionistCalls.deletedAt), id ? eq(receptionistCalls.id, id) : undefined);
const boundPhones = (practiceId: string, locationId: string) => phoneBindings().filter((binding) => binding.practiceId === practiceId && binding.locationId === locationId).map((binding) => binding.phoneNumber).sort();
const reasonMessages: Record<string, string> = {
  deployment_disabled: "Receptionist calls are not enabled on this installation.",
  service_not_configured: "The receptionist service needs to be configured by your hosting administrator.",
  recovery_hold: "Receptionist calls are paused while this practice is in protected data review.",
  practice_unavailable: "This practice is unavailable.",
  voice_allowance_not_configured: "Hosted voice allowance is not configured. Calls remain paused; no overage charges are enabled.",
  billing_setup_required: "Add a card to your active trial before using the receptionist.",
  subscription_inactive: "An active hosted subscription is required for receptionist calls.",
  number_not_configured: "Connect a practice phone number through your hosting administrator before testing calls.",
  concurrency_limit: "Finish the active call or resolve its pending recovery before starting another call.",
  voice_allowance_exhausted: "There is not enough voice allowance remaining for another call.",
};

const publicCall = {
  id: receptionistCalls.id, locationId: receptionistCalls.locationId,
  callerNumber: receptionistCalls.callerNumber, calledNumber: receptionistCalls.calledNumber,
  status: receptionistCalls.status, terminalReason: receptionistCalls.terminalReason,
  startedAt: receptionistCalls.startedAt, endedAt: receptionistCalls.endedAt,
  durationSeconds: receptionistCalls.durationSeconds, usageVerified: receptionistCalls.usageVerified,
  handledAt: receptionistCalls.handledAt, mode: receptionistCalls.mode,
  configRevision: receptionistCalls.configRevision, followupStatus: receptionistCalls.followupStatus,
  assigneeId: receptionistCalls.assigneeId,
};
const assignee = alias(users, "receptionist_assignee");
const eventExists = (practiceId: string, type: string) => sql<boolean>`exists (select 1 from ${receptionistEvents} where ${receptionistEvents.callId} = ${receptionistCalls.id} and ${receptionistEvents.practiceId} = ${practiceId} and ${receptionistEvents.deletedAt} is null and ${receptionistEvents.type} = ${type})`;
const needsAttention = (practiceId: string) => sql<boolean>`(${receptionistCalls.status} = 'recovering' or (${receptionistCalls.status} <> 'ended' and ${receptionistCalls.leaseExpiresAt} < now()) or (${receptionistCalls.status} = 'ended' and ${receptionistCalls.terminalReason} not in ('completed','transferred')) or (${receptionistCalls.terminalReason} is distinct from 'transferred' and exists (select 1 from ${receptionistEvents} where ${receptionistEvents.callId} = ${receptionistCalls.id} and ${receptionistEvents.practiceId} = ${practiceId} and ${receptionistEvents.deletedAt} is null and ${receptionistEvents.type} = 'transfer' and ${receptionistEvents.payload}->>'state' in ('failed','unknown'))))`;
const callDetails = (practiceId: string) => ({
  ...publicCall, locationName: locations.name, assigneeName: assignee.name,
  messageCount: sql<number>`(select count(*)::int from ${receptionistEvents} where ${receptionistEvents.callId} = ${receptionistCalls.id} and ${receptionistEvents.practiceId} = ${practiceId} and ${receptionistEvents.deletedAt} is null and ${receptionistEvents.type} = 'message')`,
  requestCount: sql<number>`(select count(*)::int from ${receptionistEvents} where ${receptionistEvents.callId} = ${receptionistCalls.id} and ${receptionistEvents.practiceId} = ${practiceId} and ${receptionistEvents.deletedAt} is null and ${receptionistEvents.type} = 'appointment_request')`,
  callerName: sql<string | null>`(select ${receptionistEvents.payload}->>'callerName' from ${receptionistEvents} where ${receptionistEvents.callId} = ${receptionistCalls.id} and ${receptionistEvents.practiceId} = ${practiceId} and ${receptionistEvents.deletedAt} is null and ${receptionistEvents.type} in ('message','appointment_request') order by ${receptionistEvents.sequence} desc limit 1)`,
  preview: sql<string | null>`(select coalesce(${receptionistEvents.payload}->>'body', ${receptionistEvents.payload}->>'reason') from ${receptionistEvents} where ${receptionistEvents.callId} = ${receptionistCalls.id} and ${receptionistEvents.practiceId} = ${practiceId} and ${receptionistEvents.deletedAt} is null and ${receptionistEvents.type} in ('message','appointment_request') order by ${receptionistEvents.sequence} desc limit 1)`,
  needsAttention: sql<boolean>`coalesce(${needsAttention(practiceId)}, false)`,
});

async function loadLocation(db: Database, practiceId: string, locationId: string) {
  const [location] = await db.select({ name: locations.name }).from(locations).where(and(eq(locations.id, locationId), eq(locations.practiceId, practiceId), isNull(locations.deletedAt))).limit(1);
  const [practice] = await db.select({ name: practices.name, timezone: practices.timezone }).from(practices).where(and(eq(practices.id, practiceId), isNull(practices.deletedAt))).limit(1);
  if (!location || !practice) throw notFound();
  return { location, practice };
}
async function lockedConfig(db: Database, practiceId: string, input: { locationId: string; expectedRevision: number }) {
  await loadLocation(db, practiceId, input.locationId);
  const [config] = await db.select().from(receptionistConfigs).where(configWhere(practiceId, input.locationId)).for("update").limit(1);
  if (!config) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "Save your receptionist settings before testing." });
  if (config.draftRevision !== input.expectedRevision) throw conflict();
  return config;
}
async function readiness(db: Database, practiceId: string, locationId: string, config?: typeof receptionistConfigs.$inferSelect) {
  const draft = configurationDraft(config ?? DEFAULT_RECEPTIONIST_CONFIG);
  const phoneNumbers = boundPhones(practiceId, locationId);
  const service = await serviceHealth(db, practiceId, locationId);
  const reason = await admissionReason(db, practiceId);
  const usage = await practiceUsage(db, practiceId);
  const [unsettled] = await db.select({ count: sql<number>`count(*)::int` }).from(receptionistCalls).where(and(callWhere(practiceId), sql`${receptionistCalls.status} <> 'ended' and (${receptionistCalls.status} = 'recovering' or ${receptionistCalls.leaseExpiresAt} < now())`));
  const budgetReason = canReserveCall({ ...usage, requestedSeconds: draft.maxCallSeconds, maxConcurrentCalls: draft.maxConcurrentCalls, hosted: billingEnforced() });
  const [approvedCall] = config?.approvedCallId ? await db.select({ calledNumber: receptionistCalls.calledNumber, configSnapshot: receptionistCalls.configSnapshot }).from(receptionistCalls).where(and(callWhere(practiceId, config.approvedCallId), eq(receptionistCalls.mode, "test"), eq(receptionistCalls.locationId, locationId), eq(receptionistCalls.configRevision, config.draftRevision), eq(receptionistCalls.status, "ended"), eq(receptionistCalls.usageVerified, true))).limit(1) : [];
  const approvalCurrent = Boolean(config?.approvedCallId && config.approvedRevision === config.draftRevision && approvedCall && phoneNumbers.includes(approvedCall.calledNumber) && testSnapshotMatches(approvedCall.configSnapshot, draft, phoneNumbers));
  const contentReady = Boolean(config) && draftContentReady(draft);
  const check = (id: string, label: string, ready: boolean, detail: string) => ({ id, label, status: ready ? "ready" as const : "needed" as const, detail });
  const checks = [
    check("phone", "Practice phone connected", phoneNumbers.length > 0 && !phoneNumbers.includes(draft.transferNumber ?? ""), phoneNumbers.length ? (phoneNumbers.includes(draft.transferNumber ?? "") ? "Choose a transfer destination different from the receptionist line." : "A phone line is assigned to this location.") : reasonMessages.number_not_configured!),
    check("service", "Voice service online", service.status === "online", service.status === "online" ? "The voice service has reported healthy durable storage in the last 90 seconds." : "Your hosting administrator needs to connect the voice service and its durable storage."),
    check("access", "Calls available", !reason, reason ? reasonMessages[reason] ?? "Receptionist calls are unavailable." : "This practice is eligible to receive receptionist calls."),
    check("content", "Practice information ready", contentReady, contentReady ? "Approved practice information is saved for this draft" : "Save your hours, emergency contact directions, and at least one FAQ or additional instruction."),
    check("allowance", "Call allowance available", !budgetReason, budgetReason ? reasonMessages[budgetReason] ?? "There is not enough voice allowance remaining for a call." : "Another call fits within the configured limits."),
    check("recovery", "Previous calls settled", !unsettled?.count, unsettled?.count ? "A previous call is waiting for the voice service to recover its records. Ask your hosting administrator to inspect service recovery; its allowance remains reserved." : "No calls are waiting for recovery."),
    check("test", "Current settings tested and approved", approvalCurrent, approvalCurrent ? "This exact draft has a completed and approved test call" : "Complete a real test call on this draft and approve the staff review checklist."),
  ];
  return { service, readiness: { canTest: checks.filter((c) => c.id !== "test").every((c) => c.status === "ready"), canPublish: checks.every((c) => c.status === "ready"), checks, blockingReasons: checks.filter((c) => c.status === "needed").map((c) => c.detail) } };
}
async function setFollowup(db: Database, practiceId: string, actorId: string, id: string, status: "open" | "in_progress" | "done") {
  const [call] = await db.select().from(receptionistCalls).where(callWhere(practiceId, id)).for("update").limit(1);
  if (!call) throw notFound();
  if (status === "done" && call.status !== "ended") throw new TRPCError({ code: "PRECONDITION_FAILED", message: "This call is still active or awaiting recovery. Follow-up can be completed after the call ends." });
  if (call.followupStatus !== status) {
    await db.update(receptionistCalls).set({ followupStatus: status, handledAt: status === "done" ? new Date() : null, handledBy: status === "done" ? actorId : null, updatedAt: new Date() }).where(callWhere(practiceId, id));
    await db.insert(receptionistActivity).values({ practiceId, callId: id, actorId, action: "status", body: status === "done" ? "Marked follow-up done" : status === "in_progress" ? "Started follow-up" : "Reopened follow-up" });
  }
  return { id };
}
const calendarDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine((s) => !Number.isNaN(Date.parse(s)) && new Date(s).toISOString().slice(0, 10) === s, "Enter a valid date.");

export const receptionistRouter = createRouter({
  availability: staff.query(async ({ ctx }) => {
    const reason = await admissionReason(ctx.db, ctx.practiceId);
    const bound = phoneBindings().some((binding) => binding.practiceId === ctx.practiceId);
    const effectiveReason = reason ?? (bound ? null : "number_not_configured");
    const [enabled] = await ctx.db.select({ id: receptionistConfigs.id }).from(receptionistConfigs).where(and(eq(receptionistConfigs.practiceId, ctx.practiceId), eq(receptionistConfigs.enabled, true), isNull(receptionistConfigs.deletedAt))).limit(1);
    const { activeCount, ...usage } = await practiceUsage(ctx.db, ctx.practiceId);
    return { available: true, canManage: ctx.user.role === "admin", mode: billingEnforced() ? "hosted" as const : "self_hosted" as const, configured: effectiveReason === null, enabled: Boolean(enabled), reason: effectiveReason, message: effectiveReason ? reasonMessages[effectiveReason] ?? "Receptionist setup is incomplete." : null, usage, activeCalls: activeCount };
  }),
  listLocations: staff.query(async ({ ctx }) => {
    const rows = await ctx.db.select({ id: locations.id, name: locations.name, isPrimary: locations.isPrimary, enabled: receptionistConfigs.enabled, draftRevision: receptionistConfigs.draftRevision, publishedRevision: receptionistConfigs.publishedRevision, publishedPhoneNumbers: receptionistConfigs.publishedPhoneNumbers }).from(locations).leftJoin(receptionistConfigs, and(eq(receptionistConfigs.locationId, locations.id), eq(receptionistConfigs.practiceId, ctx.practiceId), isNull(receptionistConfigs.deletedAt))).where(and(eq(locations.practiceId, ctx.practiceId), isNull(locations.deletedAt))).orderBy(desc(locations.isPrimary), asc(locations.name));
    return Promise.all(rows.map(async ({ draftRevision, publishedPhoneNumbers, ...row }) => {
      const phoneNumbers = boundPhones(ctx.practiceId, row.id);
      const needsRetest = Boolean(row.publishedRevision && !phoneNumbersMatch(phoneNumbers, publishedPhoneNumbers));
      return { ...row, enabled: row.enabled ?? false, phoneNumbers, needsRetest, hasUnpublishedChanges: !row.publishedRevision || draftRevision !== row.publishedRevision || needsRetest, service: await serviceHealth(ctx.db, ctx.practiceId, row.id) };
    }));
  }),
  getConfig: admin.input(locationInput).query(async ({ ctx, input }) => {
    const { location, practice } = await loadLocation(ctx.db, ctx.practiceId, input.locationId);
    const [config] = await ctx.db.select().from(receptionistConfigs).where(configWhere(ctx.practiceId, input.locationId)).limit(1);
    const setup = await readiness(ctx.db, ctx.practiceId, input.locationId, config);
    const recentTestCallRows = await ctx.db.select({ ...publicCall, configSnapshot: receptionistCalls.configSnapshot }).from(receptionistCalls).where(and(callWhere(ctx.practiceId), eq(receptionistCalls.locationId, input.locationId), eq(receptionistCalls.mode, "test"), eq(receptionistCalls.configRevision, config?.draftRevision ?? 1))).orderBy(desc(receptionistCalls.startedAt)).limit(5);
    const recentTestCalls = recentTestCallRows.filter((call) => config && testSnapshotMatches(call.configSnapshot, configurationDraft(config), boundPhones(ctx.practiceId, input.locationId))).map(({ configSnapshot: _snapshot, ...call }) => call);
    return {
      config: receptionistConfigSchema.parse({ ...configurationDraft(config ?? DEFAULT_RECEPTIONIST_CONFIG), locationId: input.locationId, enabled: config?.enabled ?? false }),
      phoneNumbers: boundPhones(ctx.practiceId, input.locationId), practiceName: practice.name, locationName: location.name, timezone: practice.timezone,
      revision: config?.draftRevision ?? 1, publishedRevision: config?.publishedRevision ?? null, publishedAt: config?.publishedAt ?? null,
      needsRetest: Boolean(config?.publishedRevision && !phoneNumbersMatch(boundPhones(ctx.practiceId, input.locationId), config.publishedPhoneNumbers)),
      hasUnpublishedChanges: !config?.publishedRevision || config.draftRevision !== config.publishedRevision || !phoneNumbersMatch(boundPhones(ctx.practiceId, input.locationId), config.publishedPhoneNumbers),
      testWindow: config?.testExpiresAt && config.testExpiresAt > new Date() && config.testCallerNumber ? { callerNumber: config.testCallerNumber, expiresAt: config.testExpiresAt, revision: config.testRevision! } : null,
      approvedTest: config?.approvedCallId && setup.readiness.checks.find((check) => check.id === "test")?.status === "ready" ? { callId: config.approvedCallId, revision: config.approvedRevision!, approvedAt: config.approvedAt! } : null,
      recentTestCalls, ...setup,
    };
  }),
  saveConfig: admin.input(receptionistConfigSchema.extend({ expectedRevision: z.number().int().positive() })).mutation(async ({ ctx, input }) => {
    await loadLocation(ctx.db, ctx.practiceId, input.locationId);
    const [previous] = await ctx.db.select().from(receptionistConfigs).where(configWhere(ctx.practiceId, input.locationId)).for("update").limit(1);
    if ((previous?.draftRevision ?? 1) !== input.expectedRevision) throw conflict();
    const draft = configurationDraft(input);
    if (boundPhones(ctx.practiceId, input.locationId).includes(draft.transferNumber ?? "")) throw new TRPCError({ code: "BAD_REQUEST", message: "The transfer destination must differ from the receptionist number." });
    const changed = !previous || !isDeepStrictEqual(configurationDraft(previous), draft);
    let config = previous;
    if (!previous) {
      [config] = await ctx.db.insert(receptionistConfigs).values({ ...draft, locationId: input.locationId, practiceId: ctx.practiceId, enabled: false }).onConflictDoNothing().returning();
      if (!config) throw conflict();
    } else if (changed) {
      [config] = await ctx.db.update(receptionistConfigs).set({ ...draft, draftRevision: previous.draftRevision + 1, testCallerNumber: null, testExpiresAt: null, testRevision: null, approvedCallId: null, approvedRevision: null, approvedAt: null, approvedBy: null, updatedAt: new Date() }).where(configWhere(ctx.practiceId, input.locationId)).returning();
    }
    return { ...receptionistConfigSchema.parse({ ...configurationDraft(config!), locationId: input.locationId, enabled: config!.enabled }), revision: config!.draftRevision };
  }),
  startTest: admin.input(revisionInput.extend({ callerNumber: phoneNumberSchema })).mutation(async ({ ctx, input }) => {
    const config = await lockedConfig(ctx.db, ctx.practiceId, input);
    const status = await readiness(ctx.db, ctx.practiceId, input.locationId, config);
    if (!status.readiness.canTest) throw new TRPCError({ code: "PRECONDITION_FAILED", message: status.readiness.checks.find((c) => c.id !== "test" && c.status === "needed")!.detail });
    const phoneNumbers = boundPhones(ctx.practiceId, input.locationId);
    if (phoneNumbers.includes(input.callerNumber)) throw new TRPCError({ code: "BAD_REQUEST", message: "Use the mobile or direct number you will call from, not the receptionist line." });
    const expiresAt = new Date(Date.now() + 15 * 60_000);
    await ctx.db.update(receptionistConfigs).set({ testCallerNumber: input.callerNumber, testExpiresAt: expiresAt, testRevision: config.draftRevision, updatedAt: new Date() }).where(configWhere(ctx.practiceId, input.locationId));
    return { callerNumber: input.callerNumber, expiresAt, revision: config.draftRevision, phoneNumbers };
  }),
  cancelTest: admin.input(locationInput).mutation(async ({ ctx, input }) => {
    await loadLocation(ctx.db, ctx.practiceId, input.locationId);
    await ctx.db.update(receptionistConfigs).set({ testCallerNumber: null, testExpiresAt: null, testRevision: null, updatedAt: new Date() }).where(configWhere(ctx.practiceId, input.locationId));
    return { cancelled: true };
  }),
  approveTest: admin.input(revisionInput.extend({ callId: z.string().uuid(), checks: receptionistTestChecksSchema })).mutation(async ({ ctx, input }) => {
    const config = await lockedConfig(ctx.db, ctx.practiceId, input);
    const [call] = await ctx.db.select().from(receptionistCalls).where(and(callWhere(ctx.practiceId, input.callId), eq(receptionistCalls.locationId, input.locationId))).limit(1);
    if (!call || !boundPhones(ctx.practiceId, input.locationId).includes(call.calledNumber) || !testSnapshotMatches(call.configSnapshot, configurationDraft(config), boundPhones(ctx.practiceId, input.locationId)) || call.mode !== "test" || call.configRevision !== config.draftRevision || call.status !== "ended" || !call.usageVerified || !["completed", "transferred"].includes(call.terminalReason ?? "")) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "Choose a successfully completed test call made on the current draft." });
    const rows = await ctx.db.select({ payload: receptionistEvents.payload }).from(receptionistEvents).where(and(eq(receptionistEvents.practiceId, ctx.practiceId), eq(receptionistEvents.callId, call.id), isNull(receptionistEvents.deletedAt)));
    const events = rows.map((r) => receptionistEventSchema.parse(r.payload));
    const hasConversation = events.some((e) => e.type === "transcript" && e.role === "caller") && events.some((e) => e.type === "transcript" && e.role === "assistant");
    const hasCapture = events.some((e) => e.type === "message" || e.type === "appointment_request");
    const hasHandoff = !config.transferNumber || events.some((e) => e.type === "transfer" && e.state === "connected");
    if (!hasConversation || !hasCapture || !hasHandoff) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "The test call needs a recorded conversation and message or appointment request. If a staff transfer number is configured, also test a successful transfer." });
    const approvedAt = new Date();
    await ctx.db.update(receptionistConfigs).set({ approvedCallId: call.id, approvedRevision: config.draftRevision, approvedAt, approvedBy: ctx.user.id, updatedAt: approvedAt }).where(configWhere(ctx.practiceId, input.locationId));
    return { callId: call.id, revision: config.draftRevision, approvedAt };
  }),
  publish: admin.input(revisionInput).mutation(async ({ ctx, input }) => {
    const config = await lockedConfig(ctx.db, ctx.practiceId, input);
    const status = await readiness(ctx.db, ctx.practiceId, input.locationId, config);
    if (!status.readiness.canPublish) throw new TRPCError({ code: "PRECONDITION_FAILED", message: status.readiness.blockingReasons[0] });
    const publishedAt = new Date();
    await ctx.db.update(receptionistConfigs).set({ enabled: true, publishedConfig: configurationDraft(config), publishedPhoneNumbers: boundPhones(ctx.practiceId, input.locationId), publishedRevision: config.draftRevision, publishedAt, publishedBy: ctx.user.id, testCallerNumber: null, testExpiresAt: null, testRevision: null, updatedAt: publishedAt }).where(configWhere(ctx.practiceId, input.locationId));
    return { enabled: true, revision: config.draftRevision, publishedAt };
  }),
  pause: admin.input(locationInput).mutation(async ({ ctx, input }) => {
    await loadLocation(ctx.db, ctx.practiceId, input.locationId);
    await ctx.db.update(receptionistConfigs).set({ enabled: false, testCallerNumber: null, testExpiresAt: null, testRevision: null, updatedAt: new Date() }).where(configWhere(ctx.practiceId, input.locationId));
    return { enabled: false };
  }),
  listCalls: staff.input(z.object({
    status: z.enum(["open", "handled"]).optional(), search: z.string().trim().max(200).optional(), locationId: z.string().uuid().optional(),
    dateFrom: calendarDate.optional(), dateTo: calendarDate.optional(), intent: z.enum(["message", "appointment_request", "attention", "test"]).optional(),
    assignment: z.enum(["mine", "unassigned"]).optional(), limit: z.number().int().min(1).max(100).default(25), offset: z.number().int().min(0).max(100000).default(0),
  }).strict().refine((v) => !v.dateFrom || !v.dateTo || v.dateFrom <= v.dateTo, "Start date must be before the end date.").default({ limit: 25, offset: 0 })).query(async ({ ctx, input }) => {
    const conditions: (SQL | undefined)[] = [callWhere(ctx.practiceId), eq(receptionistCalls.mode, input.intent === "test" ? "test" : "live")];
    if (input.status) conditions.push(input.status === "open" ? sql`${receptionistCalls.followupStatus} <> 'done'` : eq(receptionistCalls.followupStatus, "done"));
    if (input.locationId) conditions.push(eq(receptionistCalls.locationId, input.locationId));
    if (input.assignment) conditions.push(input.assignment === "mine" ? eq(receptionistCalls.assigneeId, ctx.user.id) : isNull(receptionistCalls.assigneeId));
    if (input.intent) conditions.push(input.intent === "test" ? eq(receptionistCalls.mode, "test") : input.intent === "attention" ? needsAttention(ctx.practiceId) : eventExists(ctx.practiceId, input.intent));
    if (input.dateFrom || input.dateTo) {
      const [practice] = await ctx.db.select({ timezone: practices.timezone }).from(practices).where(eq(practices.id, ctx.practiceId)).limit(1);
      const zone = practice?.timezone ?? "UTC";
      if (input.dateFrom) conditions.push(sql`${receptionistCalls.startedAt} >= (${input.dateFrom}::date::timestamp at time zone ${zone})`);
      if (input.dateTo) conditions.push(sql`${receptionistCalls.startedAt} < ((${input.dateTo}::date + 1)::timestamp at time zone ${zone})`);
    }
    if (input.search) {
      const search = `%${input.search.replace(/[\\%_]/g, "\\$&")}%`;
      conditions.push(sql`(${receptionistCalls.callerNumber} ilike ${search} or exists (select 1 from ${receptionistEvents} where ${receptionistEvents.callId} = ${receptionistCalls.id} and ${receptionistEvents.practiceId} = ${ctx.practiceId} and ${receptionistEvents.deletedAt} is null and ${receptionistEvents.type} in ('message','appointment_request') and (${receptionistEvents.payload}->>'callerName' ilike ${search} or ${receptionistEvents.payload}->>'body' ilike ${search} or ${receptionistEvents.payload}->>'reason' ilike ${search})))`);
    }
    const where = and(...conditions);
    const items = await ctx.db.select(callDetails(ctx.practiceId)).from(receptionistCalls).innerJoin(locations, and(eq(locations.id, receptionistCalls.locationId), eq(locations.practiceId, ctx.practiceId))).leftJoin(assignee, and(eq(assignee.id, receptionistCalls.assigneeId), eq(assignee.practiceId, ctx.practiceId))).where(where).orderBy(desc(receptionistCalls.startedAt), desc(receptionistCalls.id)).limit(input.limit).offset(input.offset);
    const [count] = await ctx.db.select({ total: sql<number>`count(*)::int` }).from(receptionistCalls).where(where);
    return { items, total: Number(count?.total ?? 0) };
  }),
  getCall: staff.input(callInput).query(async ({ ctx, input }) => {
    const [call] = await ctx.db.select(callDetails(ctx.practiceId)).from(receptionistCalls).innerJoin(locations, and(eq(locations.id, receptionistCalls.locationId), eq(locations.practiceId, ctx.practiceId))).leftJoin(assignee, and(eq(assignee.id, receptionistCalls.assigneeId), eq(assignee.practiceId, ctx.practiceId))).where(callWhere(ctx.practiceId, input.id)).limit(1);
    if (!call) throw notFound();
    const rows = await ctx.db.select({ id: receptionistEvents.id, createdAt: receptionistEvents.createdAt, sequence: receptionistEvents.sequence, payload: receptionistEvents.payload }).from(receptionistEvents).where(and(eq(receptionistEvents.practiceId, ctx.practiceId), eq(receptionistEvents.callId, call.id), isNull(receptionistEvents.deletedAt))).orderBy(asc(receptionistEvents.sequence));
    const activity = await ctx.db.select({ id: receptionistActivity.id, createdAt: receptionistActivity.createdAt, actorId: receptionistActivity.actorId, actorName: users.name, action: receptionistActivity.action, body: receptionistActivity.body }).from(receptionistActivity).innerJoin(users, and(eq(users.id, receptionistActivity.actorId), eq(users.practiceId, ctx.practiceId))).where(and(eq(receptionistActivity.practiceId, ctx.practiceId), eq(receptionistActivity.callId, call.id), isNull(receptionistActivity.deletedAt))).orderBy(asc(receptionistActivity.createdAt), asc(receptionistActivity.id));
    return { call, events: rows.map((row) => ({ id: row.id, createdAt: row.createdAt, sequence: row.sequence, event: receptionistEventSchema.parse(row.payload) })), notes: activity.filter((a) => a.action === "note").map((a) => ({ id: a.id, body: a.body, createdAt: a.createdAt, authorId: a.actorId, authorName: a.actorName })), history: activity.map((a) => ({ id: a.id, action: a.action, createdAt: a.createdAt, actorId: a.actorId, actorName: a.actorName, detail: a.body })) };
  }),
  assignableStaff: staff.query(({ ctx }) => ctx.db.select({ id: users.id, name: users.name, role: users.role }).from(users).where(and(eq(users.practiceId, ctx.practiceId), isNull(users.deletedAt), sql`${users.role} <> 'viewer'`)).orderBy(asc(users.name))),
  assignCall: staff.input(callInput.extend({ assigneeId: z.string().uuid().nullable() })).mutation(async ({ ctx, input }) => {
    const [call] = await ctx.db.select().from(receptionistCalls).where(callWhere(ctx.practiceId, input.id)).for("update").limit(1);
    if (!call) throw notFound();
    let assignedName: string | null = null;
    if (input.assigneeId) {
      const [person] = await ctx.db.select({ name: users.name }).from(users).where(and(eq(users.id, input.assigneeId), eq(users.practiceId, ctx.practiceId), isNull(users.deletedAt), sql`${users.role} <> 'viewer'`)).limit(1);
      if (!person) throw new TRPCError({ code: "BAD_REQUEST", message: "Choose an active staff member from this practice." });
      assignedName = person.name;
    }
    if (call.assigneeId !== input.assigneeId) {
      await ctx.db.update(receptionistCalls).set({ assigneeId: input.assigneeId, updatedAt: new Date() }).where(callWhere(ctx.practiceId, input.id));
      await ctx.db.insert(receptionistActivity).values({ practiceId: ctx.practiceId, callId: input.id, actorId: ctx.user.id, action: "assignment", body: assignedName ? `Assigned to ${assignedName}` : "Removed assignment" });
    }
    return { id: input.id };
  }),
  addNote: staff.input(callInput.extend({ body: z.string().trim().min(1).max(4000) })).mutation(async ({ ctx, input }) => {
    const [call] = await ctx.db.select({ id: receptionistCalls.id }).from(receptionistCalls).where(callWhere(ctx.practiceId, input.id)).limit(1);
    if (!call) throw notFound();
    const [note] = await ctx.db.insert(receptionistActivity).values({ practiceId: ctx.practiceId, callId: input.id, actorId: ctx.user.id, action: "note", body: input.body }).returning({ id: receptionistActivity.id });
    return note!;
  }),
  updateFollowup: staff.input(callInput.extend({ status: z.enum(["open", "in_progress", "done"]) })).mutation(({ ctx, input }) => setFollowup(ctx.db, ctx.practiceId, ctx.user.id, input.id, input.status)),
  markHandled: staff.input(callInput.extend({ handled: z.boolean() })).mutation(({ ctx, input }) => setFollowup(ctx.db, ctx.practiceId, ctx.user.id, input.id, input.handled ? "done" : "open")),
  summary: staff.query(async ({ ctx }) => {
    const currentPeriod = periodMonth(new Date());
    const [counts] = await ctx.db.select({
      needsReview: sql<number>`count(*) filter (where ${receptionistCalls.mode} = 'live' and ${receptionistCalls.followupStatus} <> 'done')::int`,
      appointmentRequests: sql<number>`count(*) filter (where ${receptionistCalls.mode} = 'live' and ${receptionistCalls.followupStatus} <> 'done' and ${eventExists(ctx.practiceId, "appointment_request")})::int`,
      needsAttention: sql<number>`count(*) filter (where ${receptionistCalls.mode} = 'live' and ${receptionistCalls.followupStatus} <> 'done' and ${needsAttention(ctx.practiceId)})::int`,
      activeCalls: sql<number>`count(*) filter (where ${receptionistCalls.status} <> 'ended')::int`,
      testCalls: sql<number>`count(*) filter (where ${receptionistCalls.mode} = 'test' and ${receptionistCalls.periodMonth} = ${currentPeriod})::int`,
      totalCalls: sql<number>`count(*) filter (where ${receptionistCalls.periodMonth} = ${currentPeriod})::int`,
    }).from(receptionistCalls).where(callWhere(ctx.practiceId));
    const daily = await ctx.db.select({ date: sql<string>`to_char(${receptionistCalls.startedAt} at time zone 'UTC', 'YYYY-MM-DD')`, seconds: sql<number>`coalesce(sum(${receptionistCalls.budgetSeconds}), 0)::int`, calls: sql<number>`count(*)::int` }).from(receptionistCalls).where(and(callWhere(ctx.practiceId), eq(receptionistCalls.periodMonth, currentPeriod))).groupBy(sql`to_char(${receptionistCalls.startedAt} at time zone 'UTC', 'YYYY-MM-DD')`).orderBy(sql`to_char(${receptionistCalls.startedAt} at time zone 'UTC', 'YYYY-MM-DD')`);
    const [practice] = await ctx.db.select({ timezone: practices.timezone }).from(practices).where(eq(practices.id, ctx.practiceId)).limit(1);
    const { activeCount: _activeCount, ...usage } = await practiceUsage(ctx.db, ctx.practiceId);
    return { needsReview: counts?.needsReview ?? 0, appointmentRequests: counts?.appointmentRequests ?? 0, needsAttention: counts?.needsAttention ?? 0, activeCalls: counts?.activeCalls ?? 0, testCalls: counts?.testCalls ?? 0, totalCalls: counts?.totalCalls ?? 0, timezone: practice?.timezone ?? "UTC", usage: { ...usage, periodMonth: currentPeriod, daily } };
  }),
});
