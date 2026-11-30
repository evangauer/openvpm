import { randomBytes } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { and, asc, desc, eq, inArray, isNull, lte, ne, or, sql } from "drizzle-orm";
import { locations, practices, receptionistCalls, receptionistConfigs, receptionistEvents, receptionistServiceStatus } from "@openpims/db";
import type { Database } from "@openpims/db/client";
import { RECEPTIONIST_LEASE_SECONDS, RECEPTIONIST_MAX_EVENTS, type InternalRequest, type InternalResponse } from "@openpims/receptionist";
import { billingEnforced } from "@/lib/billing/plans";
import { readHostedAiAccess } from "@/lib/billing/ai-access";
import { canReserveCall, hashLease, hostedIncludedSeconds, internalTokenConfigured, periodMonth, phoneBindings, receptionistEnabled, settlementBudget } from "./policy";
import { callConfigurationSnapshot, phoneNumbersMatch, selectCallConfiguration, testCallCanContinue } from "./configuration";

type Call = typeof receptionistCalls.$inferSelect;
const callWhere = (id: string) => and(eq(receptionistCalls.id, id), isNull(receptionistCalls.deletedAt));
const configWhere = (practiceId: string, locationId: string) => and(eq(receptionistConfigs.practiceId, practiceId), eq(receptionistConfigs.locationId, locationId), isNull(receptionistConfigs.deletedAt));
const expiresAt = (now: Date) => new Date(now.getTime() + RECEPTIONIST_LEASE_SECONDS * 1000);
const token = () => randomBytes(32).toString("hex");

export async function serviceHealth(db: Database, practiceId: string, locationId: string, now = new Date()) {
  const lines = phoneBindings().filter((binding) => binding.practiceId === practiceId && binding.locationId === locationId).map((binding) => binding.phoneNumber);
  if (!lines.length) return { status: "not_connected" as const, lastSeenAt: null, storageReady: false };
  const rows = await db.select({ phoneNumber: receptionistServiceStatus.phoneNumber, lastSeenAt: receptionistServiceStatus.lastSeenAt, storageReady: receptionistServiceStatus.storageReady }).from(receptionistServiceStatus)
    .where(and(eq(receptionistServiceStatus.practiceId, practiceId), eq(receptionistServiceStatus.locationId, locationId), inArray(receptionistServiceStatus.phoneNumber, lines), isNull(receptionistServiceStatus.deletedAt))).orderBy(desc(receptionistServiceStatus.lastSeenAt));
  // Each routed number must have a serving worker with healthy storage. One
  // connected line must not make unserved lines appear ready for publication.
  const healthyLines = lines.map((phoneNumber) => rows.find((row) => row.phoneNumber === phoneNumber && row.storageReady && row.lastSeenAt.getTime() > now.getTime() - 90_000));
  const allHealthy = healthyLines.every((row) => Boolean(row));
  const lastSeenAt = allHealthy ? new Date(Math.min(...healthyLines.map((row) => row!.lastSeenAt.getTime()))) : rows[0]?.lastSeenAt ?? null;
  return { status: allHealthy ? "online" as const : "offline" as const, lastSeenAt, storageReady: allHealthy };
}

export async function practiceUsage(db: Database, practiceId: string, now = new Date()) {
  const [usage] = await db.select({
    usedSeconds: sql<number>`coalesce(sum(case when ${receptionistCalls.status} = 'ended' and ${receptionistCalls.periodMonth} = ${periodMonth(now)} then ${receptionistCalls.budgetSeconds} else 0 end), 0)::int`,
    // Include calls crossing a month boundary. Their reservation cannot disappear at midnight.
    reservedSeconds: sql<number>`coalesce(sum(case when ${receptionistCalls.status} <> 'ended' then ${receptionistCalls.reservedSeconds} else 0 end), 0)::int`,
    activeCount: sql<number>`count(*) filter (where ${receptionistCalls.status} <> 'ended')::int`,
  }).from(receptionistCalls).where(and(eq(receptionistCalls.practiceId, practiceId), isNull(receptionistCalls.deletedAt)));
  return {
    usedSeconds: Number(usage?.usedSeconds ?? 0),
    reservedSeconds: Number(usage?.reservedSeconds ?? 0),
    activeCount: Number(usage?.activeCount ?? 0),
    includedSeconds: billingEnforced() ? hostedIncludedSeconds() : null,
  };
}

/** Called inside the caller's tenant/system transaction. Reads only server-owned entitlement facts. */
export async function admissionReason(db: Database, practiceId: string): Promise<string | null> {
  if (!receptionistEnabled()) return "deployment_disabled";
  if (!internalTokenConfigured()) return "service_not_configured";
  const [practice] = await db.select({ recoveryHold: practices.recoveryHold }).from(practices)
    .where(and(eq(practices.id, practiceId), isNull(practices.deletedAt))).limit(1);
  if (!practice) return "practice_unavailable";
  if (practice.recoveryHold) return "recovery_hold";
  if (billingEnforced() && hostedIncludedSeconds() === null) return "voice_allowance_not_configured";
  const access = await readHostedAiAccess(db, practiceId);
  return access?.allowed ? null : access?.reason ?? "practice_unavailable";
}

async function admit(db: Database, request: Extract<InternalRequest, { action: "admit" }>, now: Date): Promise<InternalResponse> {
  const binding = phoneBindings().find((row) => row.phoneNumber === request.calledNumber);
  if (!binding) return { status: "denied", reason: "number_not_configured" };
  // The practice lock serializes reservations across every location and concurrent worker.
  const [practice] = await db.select().from(practices).where(and(eq(practices.id, binding.practiceId), isNull(practices.deletedAt))).for("update").limit(1);
  if (!practice) return { status: "denied", reason: "practice_unavailable" };
  const [existing] = await db.select().from(receptionistCalls).where(or(eq(receptionistCalls.providerCallId, request.providerCallId), eq(receptionistCalls.webhookEventId, request.webhookEventId))).for("update").limit(1);
  if (existing) {
    // A transport retry can follow a committed admission whose ACK was lost.
    // Only the exact original attempt can reconcile it. Never grant another
    // webhook delivery or worker authority over an already owned call.
    if (existing.status === "active" && !existing.deletedAt &&
        existing.practiceId === binding.practiceId && existing.locationId === binding.locationId &&
        existing.providerCallId === request.providerCallId && existing.webhookEventId === request.webhookEventId &&
        existing.calledNumber === request.calledNumber && existing.callerNumber === request.callerNumber &&
        ownsCall(existing, { workerId: request.workerId, leaseToken: request.admissionToken })) {
      return { status: "admission_recovery", callId: existing.id, leaseToken: request.admissionToken,
        startedAt: existing.startedAt.toISOString(), maxCallSeconds: existing.reservedSeconds };
    }
    return { status: "duplicate" };
  }
  const reason = await admissionReason(db, binding.practiceId);
  if (reason) return { status: "denied", reason };
  const [config] = await db.select().from(receptionistConfigs).where(configWhere(binding.practiceId, binding.locationId)).limit(1);
  const [location] = await db.select().from(locations).where(and(eq(locations.id, binding.locationId), eq(locations.practiceId, binding.practiceId), isNull(locations.deletedAt))).limit(1);
  if (!config || !location) return { status: "denied", reason: "receptionist_disabled" };
  const selected = selectCallConfiguration(config, request.callerNumber, now);
  const boundPhoneNumbers = phoneBindings().filter((line) => line.practiceId === binding.practiceId && line.locationId === binding.locationId).map((line) => line.phoneNumber).sort();
  if (selected?.mode === "live" && !phoneNumbersMatch(boundPhoneNumbers, config.publishedPhoneNumbers)) return { status: "denied", reason: "phone_setup_requires_test" };
  if (!selected) return { status: "denied", reason: "receptionist_disabled" };
  const activeConfig = selected.draft;
  const usage = await practiceUsage(db, binding.practiceId, now);
  const denied = canReserveCall({ ...usage, maxConcurrentCalls: activeConfig.maxConcurrentCalls, requestedSeconds: activeConfig.maxCallSeconds, hosted: billingEnforced() });
  if (denied) return { status: "denied", reason: denied };
  const leaseToken = request.admissionToken;
  const leaseExpiresAt = expiresAt(now);
  const [call] = await db.insert(receptionistCalls).values({
    practiceId: binding.practiceId, locationId: binding.locationId, configId: config.id,
    providerCallId: request.providerCallId, webhookEventId: request.webhookEventId,
    callerNumber: request.callerNumber, calledNumber: request.calledNumber, startedAt: now,
    reservedSeconds: activeConfig.maxCallSeconds, periodMonth: periodMonth(now), mode: selected.mode,
    configRevision: selected.revision, configSnapshot: callConfigurationSnapshot(activeConfig, boundPhoneNumbers),
    workerId: request.workerId, leaseHash: hashLease(leaseToken), leaseExpiresAt,
  }).onConflictDoNothing().returning({ id: receptionistCalls.id });
  if (!call) return { status: "duplicate" };
  return {
    status: "admitted", callId: call.id, leaseToken, leaseExpiresAt: leaseExpiresAt.toISOString(), startedAt: now.toISOString(),
    config: { practiceName: practice.name, locationName: location.name, timezone: practice.timezone, hours: activeConfig.hours, greeting: activeConfig.greeting, instructions: activeConfig.instructions, faqs: activeConfig.faqs, emergencyInstructions: activeConfig.emergencyInstructions, transferNumber: activeConfig.transferNumber, maxCallSeconds: activeConfig.maxCallSeconds, voice: activeConfig.voice },
  };
}

function ownsCall(call: Call, request: { workerId: string; leaseToken: string }): boolean {
  return call.workerId === request.workerId && call.leaseHash === hashLease(request.leaseToken);
}

export async function dispatchInternalRequest(db: Database, request: InternalRequest, now = new Date()): Promise<InternalResponse> {
  if (request.action === "service_status") {
    const bindings = phoneBindings();
    const selected = [...new Set(request.phoneNumbers)].map((phone) => bindings.find((binding) => binding.phoneNumber === phone));
    if (selected.some((binding) => !binding)) return { status: "rejected", reason: "number_not_configured" };
    for (const binding of selected) {
      const [location] = await db.select({ id: locations.id }).from(locations).where(and(eq(locations.id, binding!.locationId), eq(locations.practiceId, binding!.practiceId), isNull(locations.deletedAt))).limit(1);
      if (!location) return { status: "rejected", reason: "location_unavailable" };
    }
    for (const binding of selected) await db.insert(receptionistServiceStatus).values({ ...binding!, workerId: request.workerId, storageReady: request.storageReady, version: request.version, lastSeenAt: now })
      .onConflictDoUpdate({ target: [receptionistServiceStatus.phoneNumber, receptionistServiceStatus.workerId], set: { practiceId: binding!.practiceId, locationId: binding!.locationId, storageReady: request.storageReady, version: request.version, lastSeenAt: now, deletedAt: null, updatedAt: now } });
    return { status: "status_recorded" };
  }
  if (request.action === "inspect_recovery" || request.action === "claim_recovery") {
    const [call] = await db.select().from(receptionistCalls).where(and(callWhere(request.callId), eq(receptionistCalls.workerId, request.workerId))).for("update").limit(1);
    if (!call) return { status: "rejected", reason: "call_not_owned" };
    const identity = { callId: call.id, providerCallId: call.providerCallId, startedAt: call.startedAt.toISOString(), maxCallSeconds: call.reservedSeconds };
    if (request.action === "inspect_recovery") return { status: "recovery_inspection", ...identity, callStatus: call.status as "active" | "recovering" | "ended", leaseExpiresAt: call.leaseExpiresAt.toISOString() };
    if (call.status === "ended") return { status: "completed" };
    const retry = call.status === "recovering" && ownsCall(call, request);
    if (!retry && call.leaseExpiresAt > now) return { status: "rejected", reason: "call_lease_active" };
    const leaseExpiresAt = expiresAt(now);
    // A stable operator proof can retry a lost claim acknowledgement. Every
    // fresh claim fences the previous runtime or recovery owner; no new call,
    // provider action or allowance release is performed here.
    await db.update(receptionistCalls).set({ status: "recovering", leaseHash: hashLease(request.leaseToken), leaseExpiresAt }).where(callWhere(call.id));
    return { status: "recovery_claimed", ...identity, leaseToken: request.leaseToken, leaseExpiresAt: leaseExpiresAt.toISOString() };
  }
  if (request.action === "admit") return admit(db, request, now);
  if (request.action === "recover") {
    const stale = await db.select().from(receptionistCalls)
      // The worker id belongs to a durable outbox volume. Another worker must
      // not settle this call while that volume still holds undelivered messages.
      .where(and(eq(receptionistCalls.workerId, request.workerId), ne(receptionistCalls.status, "ended"), lte(receptionistCalls.leaseExpiresAt, now), isNull(receptionistCalls.deletedAt)))
      .orderBy(asc(receptionistCalls.leaseExpiresAt)).limit(request.limit).for("update", { skipLocked: true });
    const calls: Extract<InternalResponse, { status: "recovery" }>["calls"] = [];
    for (const call of stale) {
      const leaseToken = token();
      await db.update(receptionistCalls).set({ status: "recovering", workerId: request.workerId, leaseHash: hashLease(leaseToken), leaseExpiresAt: expiresAt(now) }).where(callWhere(call.id));
      calls.push({ callId: call.id, leaseToken, providerCallId: call.providerCallId, startedAt: call.startedAt.toISOString(), maxCallSeconds: call.reservedSeconds });
    }
    return { status: "recovery", calls };
  }
  const [call] = await db.select().from(receptionistCalls).where(callWhere(request.callId)).for("update").limit(1);
  if (!call || !ownsCall(call, request)) return { status: "rejected", reason: "call_not_owned" };
  if (request.action === "complete") {
    if (call.status === "ended") return { status: "duplicate" };
    const usageVerified = request.usageVerified && request.durationSeconds !== undefined && request.reason !== "recovered";
    await db.update(receptionistCalls).set({
      status: "ended", endedAt: now, terminalReason: request.reason,
      durationSeconds: request.durationSeconds ?? null, usageVerified,
      budgetSeconds: settlementBudget({ reservedSeconds: call.reservedSeconds, elapsedSeconds: (now.getTime() - call.startedAt.getTime()) / 1000, durationSeconds: request.durationSeconds, usageVerified }),
    }).where(callWhere(call.id));
    return { status: "completed" };
  }
  if (request.action === "event") {
    const [existing] = await db.select({ payload: receptionistEvents.payload }).from(receptionistEvents).where(and(eq(receptionistEvents.callId, call.id), eq(receptionistEvents.practiceId, call.practiceId), eq(receptionistEvents.eventId, request.eventId))).limit(1);
    if (existing) return isDeepStrictEqual(existing.payload, request.event) ? { status: "duplicate" } : { status: "rejected", reason: "event_id_conflict" };
  }
  if (call.status === "ended" || call.leaseExpiresAt <= now) return request.action === "heartbeat" ? { status: "stop", reason: "call_not_active" } : { status: "rejected", reason: "call_not_active" };
  if (request.action === "heartbeat") {
    if (call.status === "recovering") return { status: "stop", reason: "recovery_required" };
    if (now.getTime() >= call.startedAt.getTime() + call.reservedSeconds * 1000) return { status: "stop", reason: "duration_limit" };
    const reason = await admissionReason(db, call.practiceId);
    const [config] = await db.select().from(receptionistConfigs).where(configWhere(call.practiceId, call.locationId)).limit(1);
    const [location] = await db.select({ id: locations.id }).from(locations).where(and(eq(locations.id, call.locationId), eq(locations.practiceId, call.practiceId), isNull(locations.deletedAt))).limit(1);
    const binding = phoneBindings().find((item) => item.phoneNumber === call.calledNumber && item.practiceId === call.practiceId && item.locationId === call.locationId);
    const boundPhoneNumbers = phoneBindings().filter((line) => line.practiceId === call.practiceId && line.locationId === call.locationId).map((line) => line.phoneNumber).sort();
    const bindingReady = config && phoneNumbersMatch(boundPhoneNumbers, config.publishedPhoneNumbers);
    const configured = config && (call.mode === "test" ? testCallCanContinue(config, call, now) : config.enabled && config.publishedConfig !== null && bindingReady);
    if (reason || !configured || !binding || !location) return { status: "stop", reason: reason ?? "receptionist_disabled" };
    const leaseExpiresAt = expiresAt(now);
    await db.update(receptionistCalls).set({ leaseExpiresAt }).where(callWhere(call.id));
    return { status: "continue", leaseExpiresAt: leaseExpiresAt.toISOString() };
  }
  if (request.event.type === "reconciliation" && call.status !== "recovering") return { status: "rejected", reason: "recovery_claim_required" };
  if (call.eventCount >= RECEPTIONIST_MAX_EVENTS) return { status: "rejected", reason: "event_limit" };
  await db.insert(receptionistEvents).values({ practiceId: call.practiceId, callId: call.id, eventId: request.eventId, sequence: call.eventCount + 1, type: request.event.type, payload: request.event });
  await db.update(receptionistCalls).set({ eventCount: call.eventCount + 1 }).where(callWhere(call.id));
  return { status: "recorded" };
}
