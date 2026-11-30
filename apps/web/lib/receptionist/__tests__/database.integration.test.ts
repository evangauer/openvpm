import { randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { and, eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import postgres from "postgres";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import * as schema from "@openpims/db";
import type { Database } from "@openpims/db/client";
import { DEFAULT_RECEPTIONIST_CONFIG, internalRequestSchema, type InternalRequest, type InternalResponse } from "@openpims/receptionist";
import { withSystem } from "@/lib/tenant-db";
import { receptionistRouter } from "@/server/routers/receptionist";
import type { TRPCContext } from "@/server/trpc";
import { dispatchInternalRequest, practiceUsage } from "../service";

// tRPC's generic audit hook imports the global client. Redirect only that
// client to the disposable database, so even an unexpectedly allowed mutation
// cannot consult an inherited DATABASE_URL. Authorization and SQL stay real.
const isolatedClient = vi.hoisted(() => ({ current: null as Database | null }));
vi.mock("@openpims/db/client", () => ({
  db: new Proxy({}, {
    get(_target, key) {
      if (!isolatedClient.current) throw new Error("Isolated database is not initialized");
      const value = Reflect.get(isolatedClient.current, key);
      return typeof value === "function" ? value.bind(isolatedClient.current) : value;
    },
  }),
}));

// Intentionally separate from DATABASE_URL: this test never reads a deployment
// connection or a .env file. It creates and drops only its own fresh database.
const describeWithPostgres = process.env.RECEPTIONIST_DB_INTEGRATION === "1"
  ? describe.sequential
  : describe.skip;
const now = new Date("2026-11-29T12:00:00.000Z");
const at = (seconds: number) => new Date(now.getTime() + seconds * 1000);
const migrationsDirectory = fileURLToPath(new URL("../../../../../packages/db/drizzle/", import.meta.url));
const rlsFile = fileURLToPath(new URL("../../../../../packages/db/rls/enable-rls.sql", import.meta.url));
type Admitted = Extract<InternalResponse, { status: "admitted" }>;

function admitted(result: InternalResponse): Admitted {
  expect(result.status).toBe("admitted");
  if (result.status !== "admitted") throw new Error("Expected admitted synthetic call");
  return result;
}

describeWithPostgres("receptionist PostgreSQL admission and recovery", () => {
  const suffix = randomUUID().replaceAll("-", "");
  const databaseName = `openvpm_receptionist_test_${suffix}`;
  const roleName = `receptionist_rls_${suffix.slice(0, 12)}`;
  let admin: ReturnType<typeof postgres> | undefined;
  let connection: ReturnType<typeof postgres> | undefined;
  let db: Database;
  let createdDatabase = false;
  let createdRole = false;
  let practiceA: string;
  let practiceB: string;
  let locationA: string;
  let locationA2: string;
  let locationB: string;
  const staffIds = new Map<string, string>();

  beforeAll(async () => {
    const value = process.env.RECEPTIONIST_TEST_DATABASE_URL;
    if (!value) throw new Error("RECEPTIONIST_TEST_DATABASE_URL is required for the isolated receptionist test server");
    const url = new URL(value);
    if (
      url.protocol !== "postgresql:" ||
      url.hostname !== "127.0.0.1" ||
      !((url.port === "55483" && url.username === "receptionist_test") || (url.port === "55484" && url.username === "receptionist_release_test")) ||
      url.pathname !== "/postgres" ||
      url.search || url.hash
    ) throw new Error("Refusing non-isolated receptionist test connection");

    admin = postgres(value, { max: 1, connect_timeout: 5, onnotice: () => {} });
    await admin.unsafe(`create database "${databaseName}"`);
    createdDatabase = true;
    url.pathname = `/${databaseName}`;
    connection = postgres(url.toString(), {
      max: 12,
      connect_timeout: 5,
      connection: { statement_timeout: 10000, lock_timeout: 8000 },
      onnotice: () => {},
    });
    db = drizzle(connection, { schema });
    isolatedClient.current = db;
    await migrate(db, { migrationsFolder: migrationsDirectory });
    await connection.unsafe(`create role "${roleName}" nologin`);
    createdRole = true;
    await connection.unsafe(readFileSync(rlsFile, "utf8").replaceAll("openpims_app", roleName)).simple();
  }, 120000);

  beforeEach(async () => {
    vi.stubEnv("RECEPTIONIST_ENABLED", "true");
    vi.stubEnv("RECEPTIONIST_INTERNAL_TOKEN", "synthetic-receptionist-test-token-0000000000");
    vi.stubEnv("HOSTED_BILLING_ENABLED", "true");
    vi.stubEnv("RECEPTIONIST_HOSTED_INCLUDED_SECONDS", "450");
    // Safe only because beforeAll created this uniquely named disposable DB.
    await connection!.unsafe("truncate receptionist_events, receptionist_calls, receptionist_configs, locations, practices cascade");
    [practiceA, practiceB, locationA, locationA2, locationB] = Array.from({ length: 5 }, () => randomUUID());
    await db.insert(schema.practices).values([
      { id: practiceA, name: "Synthetic Reception Clinic A", subscriptionTier: "cloud", billingStatus: "active" },
      { id: practiceB, name: "Synthetic Reception Clinic B", subscriptionTier: "cloud", billingStatus: "active" },
    ]);
    await db.insert(schema.locations).values([
      { id: locationA, practiceId: practiceA, name: "Synthetic location A", isPrimary: true },
      { id: locationA2, practiceId: practiceA, name: "Synthetic location A2" },
      { id: locationB, practiceId: practiceB, name: "Synthetic location B", isPrimary: true },
    ]);
    staffIds.clear();
    for (const practiceId of [practiceA, practiceB]) for (const role of ["admin", "front_desk", "viewer"] as const) {
      const id = randomUUID();
      staffIds.set(`${practiceId}:${role}`, id);
      await db.insert(schema.users).values({ id, practiceId, role, email: `${id}@example.invalid`, name: `Synthetic ${role}`, passwordHash: "synthetic-test-no-login" });
    }
    const draft = { greeting: "Synthetic reception", instructions: "We accept new clients.", hours: "Monday to Friday 9 to 5", faqs: [], emergencyInstructions: "Call the nearest emergency clinic for urgent concerns.", transferNumber: null, voice: "Ara" as const, maxCallSeconds: 300, maxConcurrentCalls: 5 };
    await db.insert(schema.receptionistConfigs).values([
      { ...draft, practiceId: practiceA, locationId: locationA, enabled: true, publishedRevision: 1, publishedConfig: draft, publishedPhoneNumbers: ["+12025550110"] },
      { ...draft, practiceId: practiceA, locationId: locationA2, enabled: true, publishedRevision: 1, publishedConfig: draft, publishedPhoneNumbers: ["+12025550111"] },
      { ...draft, practiceId: practiceB, locationId: locationB, enabled: true, publishedRevision: 1, publishedConfig: draft, publishedPhoneNumbers: ["+12025550112"] },
    ]);
    vi.stubEnv("RECEPTIONIST_PHONE_BINDINGS", JSON.stringify([
      { phoneNumber: "+12025550110", practiceId: practiceA, locationId: locationA },
      { phoneNumber: "+12025550111", practiceId: practiceA, locationId: locationA2 },
      { phoneNumber: "+12025550112", practiceId: practiceB, locationId: locationB },
    ]));
  });

  afterEach(() => vi.unstubAllEnvs());
  afterAll(async () => {
    isolatedClient.current = null;
    await connection?.end({ timeout: 5 });
    if (admin) {
      if (createdDatabase) await admin.unsafe(`drop database "${databaseName}"`);
      if (createdRole) await admin.unsafe(`drop role "${roleName}"`);
      await admin.end({ timeout: 5 });
    }
  });

  function dispatch(request: InternalRequest, time = now) {
    return withSystem(db, (tx) => dispatchInternalRequest(tx, request, time));
  }
  function incoming(id: string, calledNumber = "+12025550110", workerId = "worker-a"): Extract<InternalRequest, { action: "admit" }> {
    return { action: "admit", providerCallId: id, webhookEventId: `webhook-${id}`, calledNumber, callerNumber: "+12025550199", workerId, admissionToken: randomBytes(32).toString("hex") };
  }
  function owner(call: Admitted, workerId = "worker-a") {
    return { callId: call.callId, leaseToken: call.leaseToken, workerId };
  }
  const usage = (id = practiceA, time = now) => withSystem(db, (tx) => practiceUsage(tx, id, time));
  function caller(practiceId: string, role: "admin" | "front_desk" | "viewer") {
    const context: TRPCContext = {
      db,
      session: {
        expires: "2099-01-01T00:00:00.000Z",
        user: { id: staffIds.get(`${practiceId}:${role}`)!, email: "synthetic@example.invalid", name: "Synthetic staff", role, practiceId },
      },
    };
    return receptionistRouter.createCaller(context);
  }

  it("serializes concurrent duplicate admissions into exactly one call and one reservation", async () => {
    const results = await Promise.all(Array.from({ length: 8 }, (_, index) => dispatch(incoming("duplicate-call", "+12025550110", `worker-${index}`))));
    expect(results.filter((result) => result.status === "admitted")).toHaveLength(1);
    expect(results.filter((result) => result.status === "duplicate")).toHaveLength(7);
    expect(await db.select().from(schema.receptionistCalls)).toHaveLength(1);
    expect(await usage()).toMatchObject({ activeCount: 1, usedSeconds: 0, reservedSeconds: 300 });
  });

  it("reconciles only the exact lost admission acknowledgement without reserving twice", async () => {
    const request = incoming("lost-admission-ack");
    const call = admitted(await dispatch(request));
    expect(call.leaseToken).toBe(request.admissionToken);
    const retry = await dispatch(request, at(3));
    expect(retry).toEqual({ status: "admission_recovery", callId: call.callId, leaseToken: call.leaseToken, startedAt: now.toISOString(), maxCallSeconds: 300 });
    expect(await db.select().from(schema.receptionistCalls)).toHaveLength(1);
    expect(await usage()).toMatchObject({ activeCount: 1, reservedSeconds: 300, usedSeconds: 0 });
    expect(await dispatch({ action: "complete", ...owner(call), reason: "recovered", durationSeconds: 300, usageVerified: false, providerTerminated: true }, at(4))).toEqual({ status: "completed" });
    expect(await dispatch(request, at(5))).toEqual({ status: "duplicate" });
    expect(await usage()).toMatchObject({ activeCount: 0, reservedSeconds: 0, usedSeconds: 300 });
  });

  it("never gives a different admission attempt or worker reconciliation authority", async () => {
    const request = incoming("admission-proof");
    admitted(await dispatch(request));
    const alternatives = [
      { ...request, admissionToken: randomBytes(32).toString("hex") },
      { ...request, workerId: "another-worker" },
      { ...request, callerNumber: "+12025550198" },
      { ...request, calledNumber: "+12025550112" },
      { ...request, webhookEventId: "another-event" },
      { ...request, providerCallId: "another-call" },
    ];
    for (const alternative of alternatives) expect(await dispatch(alternative, at(2))).toEqual({ status: "duplicate" });
    await dispatch({ action: "recover", workerId: request.workerId, limit: 10 }, at(91));
    expect(await dispatch(request, at(92))).toEqual({ status: "duplicate" });
    expect(await usage()).toMatchObject({ activeCount: 1, reservedSeconds: 300 });
  });

  it("reserves one practice-wide allowance across simultaneously admitted locations", async () => {
    const results = await Promise.all([
      dispatch(incoming("location-a", "+12025550110")),
      dispatch(incoming("location-a2", "+12025550111")),
    ]);
    expect(results.filter((result) => result.status === "admitted")).toHaveLength(1);
    expect(results).toContainEqual({ status: "denied", reason: "voice_allowance_exhausted" });
    expect(await usage()).toMatchObject({ activeCount: 1, reservedSeconds: 300 });
    admitted(await dispatch(incoming("other-practice", "+12025550112")));
    expect(await usage(practiceB)).toMatchObject({ activeCount: 1, reservedSeconds: 300 });
  });

  it("enforces concurrency even when allowance could pay for more calls", async () => {
    vi.stubEnv("RECEPTIONIST_HOSTED_INCLUDED_SECONDS", "3000");
    await db.update(schema.receptionistConfigs).set({ maxConcurrentCalls: 1, publishedConfig: sql`published_config || '{"maxConcurrentCalls":1}'::jsonb` }).where(eq(schema.receptionistConfigs.practiceId, practiceA));
    const results = await Promise.all([
      dispatch(incoming("concurrent-a")),
      dispatch(incoming("concurrent-b", "+12025550111")),
    ]);
    expect(results.filter((result) => result.status === "admitted")).toHaveLength(1);
    expect(results).toContainEqual({ status: "denied", reason: "concurrency_limit" });
  });

  it("fails closed on a number bound to another practice's location and enforces the composite FK", async () => {
    vi.stubEnv("RECEPTIONIST_PHONE_BINDINGS", JSON.stringify([{ phoneNumber: "+12025550110", practiceId: practiceA, locationId: locationB }]));
    expect(await dispatch(incoming("wrong-location"))).toEqual({ status: "denied", reason: "receptionist_disabled" });
    expect(await db.select().from(schema.receptionistCalls)).toHaveLength(0);
    await expect(connection!`insert into receptionist_configs (practice_id, location_id, greeting) values (${practiceA}, ${locationB}, 'Invalid cross-practice config')`).rejects.toMatchObject({ code: "23503" });
  });

  it("deduplicates concurrent tool deliveries and rejects reuse of an event ID with different content", async () => {
    const call = admitted(await dispatch(incoming("message-call")));
    const event: Extract<InternalRequest, { action: "event" }> = {
      action: "event", ...owner(call), eventId: "tool-1",
      event: { type: "appointment_request", callerName: "Synthetic Caller", callbackNumber: null, petName: "Synthetic Pet", body: "Please call to arrange an appointment. This is a request only." },
    };
    const results = await Promise.all(Array.from({ length: 6 }, () => dispatch(event, at(5))));
    expect(results.filter((result) => result.status === "recorded")).toHaveLength(1);
    expect(results.filter((result) => result.status === "duplicate")).toHaveLength(5);
    expect(await dispatch({ ...event, event: { type: "message", callerName: "Synthetic Caller", callbackNumber: null, petName: "Synthetic Pet", body: "Changed tool content" } }, at(6))).toEqual({ status: "rejected", reason: "event_id_conflict" });
    const events = await db.select().from(schema.receptionistEvents);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ practiceId: practiceA, callId: call.callId, type: "appointment_request", sequence: 1 });
    const [record] = await db.select().from(schema.receptionistCalls);
    expect(record.eventCount).toBe(1);
  });

  it("settles a confirmed completion once and makes only its unused reservation available", async () => {
    const call = admitted(await dispatch(incoming("settlement-call")));
    const completion: Extract<InternalRequest, { action: "complete" }> = { action: "complete", ...owner(call), reason: "completed", durationSeconds: 80, usageVerified: true, providerTerminated: true };
    expect(await dispatch(completion, at(80))).toEqual({ status: "completed" });
    expect(await dispatch(completion, at(81))).toEqual({ status: "duplicate" });
    expect(await usage()).toMatchObject({ activeCount: 0, reservedSeconds: 0, usedSeconds: 80 });
    admitted(await dispatch(incoming("after-settlement"), at(82)));
    expect(await usage()).toMatchObject({ activeCount: 1, reservedSeconds: 300, usedSeconds: 80 });
    expect(await dispatch(incoming("cannot-spend-twice"), at(83))).toEqual({ status: "denied", reason: "voice_allowance_exhausted" });
  });

  it("requires provider termination evidence and preserves reservation while recovery fences the previous owner", async () => {
    const call = admitted(await dispatch(incoming("recovery-call")));
    expect(internalRequestSchema.safeParse({ action: "complete", ...owner(call), reason: "completed", usageVerified: false, providerTerminated: false }).success).toBe(false);
    expect(await dispatch({ action: "heartbeat", ...owner(call) }, at(91))).toEqual({ status: "stop", reason: "call_not_active" });
    expect(await dispatch({ action: "recover", workerId: "different-volume-worker", limit: 10 }, at(91))).toEqual({ status: "recovery", calls: [] });
    const recovery = await dispatch({ action: "recover", workerId: "worker-a", limit: 10 }, at(91));
    expect(recovery.status).toBe("recovery");
    if (recovery.status !== "recovery") throw new Error("Expected recovery claim");
    expect(recovery.calls).toHaveLength(1);
    expect(recovery.calls[0].providerCallId).toBe("recovery-call");
    expect(recovery.calls[0].leaseToken).not.toBe(call.leaseToken);
    expect(await usage()).toMatchObject({ activeCount: 1, reservedSeconds: 300, usedSeconds: 0 });
    expect(await dispatch({ action: "complete", ...owner(call), reason: "completed", durationSeconds: 1, usageVerified: true, providerTerminated: true }, at(92))).toEqual({ status: "rejected", reason: "call_not_owned" });
    expect(await dispatch(incoming("while-recovering"), at(92))).toEqual({ status: "denied", reason: "voice_allowance_exhausted" });
    const recovered = recovery.calls[0];
    expect(await dispatch({ action: "complete", callId: recovered.callId, leaseToken: recovered.leaseToken, workerId: "worker-a", reason: "recovered", usageVerified: false, providerTerminated: true }, at(95))).toEqual({ status: "completed" });
    expect(await usage()).toMatchObject({ activeCount: 0, reservedSeconds: 0, usedSeconds: 300 });
    const [record] = await db.select().from(schema.receptionistCalls);
    expect(record).toMatchObject({ status: "ended", terminalReason: "recovered", usageVerified: false, durationSeconds: null, budgetSeconds: 300 });
    expect(await dispatch(incoming("after-unknown-usage"), at(96))).toEqual({ status: "denied", reason: "voice_allowance_exhausted" });
  });

  it("does not grant the same stale call twice to concurrent restarts of its stable worker", async () => {
    admitted(await dispatch(incoming("recovery-race")));
    const responses = await Promise.all([
      dispatch({ action: "recover", workerId: "worker-a", limit: 10 }, at(91)),
      dispatch({ action: "recover", workerId: "worker-a", limit: 10 }, at(91)),
    ]);
    const claimed = responses.flatMap((response) => response.status === "recovery" ? response.calls : []);
    expect(claimed).toHaveLength(1);
    expect(await usage()).toMatchObject({ reservedSeconds: 300, activeCount: 1 });
  });

  it("allows only exact event retries after completion to drain a lost acknowledgement", async () => {
    const call = admitted(await dispatch(incoming("late-event-retry")));
    const event: Extract<InternalRequest, { action: "event" }> = {
      action: "event", ...owner(call), eventId: "tool-before-completion",
      event: { type: "message", callerName: "Synthetic Caller", callbackNumber: null, petName: null, body: "Please call back." },
    };
    expect(await dispatch(event, at(2))).toEqual({ status: "recorded" });
    expect(await dispatch({ action: "complete", ...owner(call), reason: "completed", durationSeconds: 10, usageVerified: true, providerTerminated: true }, at(10))).toEqual({ status: "completed" });
    expect(await dispatch(event, at(12))).toEqual({ status: "duplicate" });
    expect(await dispatch({ ...event, event: { type: "message", callerName: "Synthetic Caller", callbackNumber: null, petName: null, body: "A different message" } }, at(12))).toEqual({ status: "rejected", reason: "event_id_conflict" });
    expect(await dispatch({ ...event, eventId: "new-event-after-completion" }, at(12))).toEqual({ status: "rejected", reason: "call_not_active" });
    expect(await db.select().from(schema.receptionistEvents)).toHaveLength(1);
    const [record] = await db.select().from(schema.receptionistCalls);
    expect(record).toMatchObject({ status: "ended", eventCount: 1, budgetSeconds: 10 });
  });

  it("keeps active reservations across a UTC month boundary and stops on recovery hold", async () => {
    const monthEnd = new Date("2026-11-30T23:59:50.000Z");
    const call = admitted(await dispatch(incoming("month-boundary"), monthEnd));
    const nextMonth = new Date("2026-12-01T00:00:10.000Z");
    expect(await usage(practiceA, nextMonth)).toMatchObject({ reservedSeconds: 300 });
    expect(await dispatch(incoming("new-month-call"), nextMonth)).toEqual({ status: "denied", reason: "voice_allowance_exhausted" });
    await db.update(schema.practices).set({ recoveryHold: true, recoveryHoldReason: "Synthetic recovery test", recoveryHoldSetAt: nextMonth }).where(eq(schema.practices.id, practiceA));
    expect(await dispatch({ action: "heartbeat", ...owner(call) }, nextMonth)).toEqual({ status: "stop", reason: "recovery_hold" });
    expect(await usage(practiceA, nextMonth)).toMatchObject({ activeCount: 1, reservedSeconds: 300 });
  });

  it("admits no hosted call without explicit allowance and access, while self-hosting bypasses billing only", async () => {
    vi.stubEnv("RECEPTIONIST_HOSTED_INCLUDED_SECONDS", "");
    expect(await dispatch(incoming("no-allowance"))).toEqual({ status: "denied", reason: "voice_allowance_not_configured" });
    vi.stubEnv("RECEPTIONIST_HOSTED_INCLUDED_SECONDS", "450");
    await db.update(schema.practices).set({ billingStatus: "canceled" }).where(eq(schema.practices.id, practiceA));
    expect(await dispatch(incoming("canceled-subscription"))).toEqual({ status: "denied", reason: "subscription_inactive" });
    vi.stubEnv("HOSTED_BILLING_ENABLED", "false");
    vi.stubEnv("RECEPTIONIST_ENABLED", "false");
    expect(await dispatch(incoming("deployment-disabled"))).toEqual({ status: "denied", reason: "deployment_disabled" });
    vi.stubEnv("RECEPTIONIST_ENABLED", "true");
    await db.update(schema.practices).set({ recoveryHold: true, recoveryHoldReason: "Synthetic recovery test", recoveryHoldSetAt: now }).where(eq(schema.practices.id, practiceA));
    expect(await dispatch(incoming("selfhost-recovery-hold"))).toEqual({ status: "denied", reason: "recovery_hold" });
    expect(await db.select().from(schema.receptionistCalls)).toHaveLength(0);
    await db.update(schema.practices).set({ recoveryHold: false }).where(eq(schema.practices.id, practiceA));
    admitted(await dispatch(incoming("selfhost-allowed")));
    expect(await usage()).toMatchObject({ activeCount: 1, reservedSeconds: 300, includedSeconds: null });
  });

  it("enforces the committed tenant RLS policies for call, event and configuration records", async () => {
    const callA = admitted(await dispatch(incoming("rls-a")));
    admitted(await dispatch(incoming("rls-b", "+12025550112")));
    await dispatch({ action: "event", ...owner(callA), eventId: "rls-message", event: { type: "message", callerName: "Synthetic Caller", callbackNumber: null, petName: null, body: "Please call back." } }, at(2));
    await db.transaction(async (tx) => {
      await tx.execute(sql.raw(`set local role "${roleName}"`));
      await tx.execute(sql`select set_config('app.current_practice_id', ${practiceB}, true)`);
      expect(await tx.select().from(schema.receptionistCalls)).toHaveLength(1);
      expect(await tx.select().from(schema.receptionistEvents)).toHaveLength(0);
      const configs = await tx.select().from(schema.receptionistConfigs);
      expect(configs).toHaveLength(1);
      expect(configs[0].practiceId).toBe(practiceB);
      expect(await tx.update(schema.receptionistCalls).set({ handledAt: new Date() }).where(and(eq(schema.receptionistCalls.id, callA.callId), eq(schema.receptionistCalls.practiceId, practiceA))).returning()).toEqual([]);
    });
    await expect(db.transaction(async (tx) => {
      await tx.execute(sql.raw(`set local role "${roleName}"`));
      await tx.execute(sql`select set_config('app.current_practice_id', ${practiceB}, true)`);
      await tx.insert(schema.receptionistEvents).values({ practiceId: practiceA, callId: callA.callId, eventId: "foreign-write", sequence: 2, type: "message", payload: {} });
    })).rejects.toThrow();
  });

  it("enforces staff roles and hides internal call ownership from the public tRPC API", async () => {
    const call = admitted(await dispatch(incoming("public-api-call")));
    const viewer = caller(practiceA, "viewer");
    await expect(viewer.listCalls({ limit: 25, offset: 0 })).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(viewer.getCall({ id: call.callId })).rejects.toMatchObject({ code: "FORBIDDEN" });
    const frontDesk = caller(practiceA, "front_desk");
    await expect(frontDesk.saveConfig({ ...DEFAULT_RECEPTIONIST_CONFIG, locationId: locationA, expectedRevision: 1 })).rejects.toMatchObject({ code: "FORBIDDEN" });
    const details = await frontDesk.getCall({ id: call.callId });
    expect(details.call.id).toBe(call.callId);
    for (const secretField of ["leaseHash", "leaseToken", "workerId", "providerCallId", "webhookEventId"]) {
      expect(details.call).not.toHaveProperty(secretField);
    }
    await expect(frontDesk.markHandled({ id: call.callId, handled: true })).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
    const [record] = await db.select().from(schema.receptionistCalls);
    expect(record.handledAt).toBeNull();
  });

  it("denies cross-practice call/configuration lookup and configuration writes through the real router", async () => {
    const call = admitted(await dispatch(incoming("private-practice-a-call")));
    const otherAdmin = caller(practiceB, "admin");
    await expect(otherAdmin.getCall({ id: call.callId })).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(otherAdmin.getConfig({ locationId: locationA })).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(otherAdmin.saveConfig({ ...DEFAULT_RECEPTIONIST_CONFIG, locationId: locationA, expectedRevision: 1 })).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(await otherAdmin.listCalls({ limit: 25, offset: 0 })).toEqual({ items: [], total: 0 });
    const [config] = await db.select().from(schema.receptionistConfigs).where(and(eq(schema.receptionistConfigs.practiceId, practiceA), eq(schema.receptionistConfigs.locationId, locationA)));
    expect(config.enabled).toBe(true);
  });
  it("keeps live settings immutable while drafts invalidate test approval and enforce optimistic revision", async () => {
    const admin = caller(practiceA, "admin");
    const initial = await admin.getConfig({ locationId: locationA });
    const saved = await admin.saveConfig({ ...initial.config, greeting: "A new draft greeting", enabled: false, expectedRevision: 1 });
    expect(saved).toMatchObject({ revision: 2, enabled: true });
    await expect(admin.saveConfig({ ...initial.config, expectedRevision: 1 })).rejects.toMatchObject({ code: "CONFLICT" });
    const live = admitted(await dispatch(incoming("draft-isolation")));
    expect(live.config.greeting).toBe("Synthetic reception");
    const [call] = await db.select().from(schema.receptionistCalls);
    expect(call).toMatchObject({ mode: "live", configRevision: 1 });
    expect(await admin.getConfig({ locationId: locationA })).toMatchObject({ revision: 2, publishedRevision: 1, hasUnpublishedChanges: true, approvedTest: null });
  });

  it("requires a healthy bound service, exact test caller and complete evidence before publication", async () => {
    const admin = caller(practiceA, "admin");
    await admin.pause({ locationId: locationA });
    const input = { locationId: locationA, expectedRevision: 1 };
    await expect(admin.startTest({ ...input, callerNumber: "+12025550199" })).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
    expect(await dispatch({ action: "service_status", workerId: "worker-a", phoneNumbers: ["+12025550999"], storageReady: true, version: "synthetic" }, new Date())).toEqual({ status: "rejected", reason: "number_not_configured" });
    expect(await dispatch({ action: "service_status", workerId: "worker-a", phoneNumbers: ["+12025550110"], storageReady: true, version: "synthetic" }, new Date())).toEqual({ status: "status_recorded" });
    await admin.startTest({ ...input, callerNumber: "+12025550199" });
    const startedAt = new Date();
    expect(await dispatch({ ...incoming("wrong-test-caller"), callerNumber: "+12025550198" }, startedAt)).toEqual({ status: "denied", reason: "receptionist_disabled" });
    const call = admitted(await dispatch(incoming("real-evidence-contract"), startedAt));
    const [savedCall] = await db.select().from(schema.receptionistCalls);
    expect(savedCall).toMatchObject({ mode: "test", configRevision: 1 });
    const checks = { greeting: true, practiceInformation: true, messageCapture: true, handoff: true } as const;
    await expect(admin.approveTest({ ...input, callId: call.callId, checks })).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
    const evidence = [
      { type: "transcript", role: "caller", text: "This is a synthetic transport fixture", itemId: "caller" },
      { type: "transcript", role: "assistant", text: "I can take a message", itemId: "assistant" },
      { type: "message", callerName: "Synthetic Caller", callbackNumber: null, petName: null, body: "Please call back." },
    ] as const;
    for (let index = 0; index < evidence.length; index++) await dispatch({ action: "event", ...owner(call), eventId: `proof-${index}`, event: evidence[index]! }, new Date());
    await dispatch({ action: "complete", ...owner(call), reason: "completed", durationSeconds: 15, usageVerified: true, providerTerminated: true }, new Date());
    // Internal synthetic envelopes exercise the software gate, not carrier acceptance.
    await admin.approveTest({ ...input, callId: call.callId, checks });
    expect(await admin.publish(input)).toMatchObject({ enabled: true, revision: 1 });
    expect(await admin.getConfig({ locationId: locationA })).toMatchObject({ testWindow: null, approvedTest: { callId: call.callId }, config: { enabled: true } });
    expect((await admin.listCalls()).total).toBe(0);
    expect((await admin.listCalls({ intent: "test" })).total).toBe(1);
    const current = await admin.getConfig({ locationId: locationA });
    await admin.saveConfig({ ...current.config, greeting: "Changed after the test", expectedRevision: 1 });
    await expect(admin.publish({ ...input, expectedRevision: 2 })).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
  });

  it("expires service health and caller windows, and pause stops test and live heartbeat", async () => {
    vi.stubEnv("RECEPTIONIST_HOSTED_INCLUDED_SECONDS", "3000");
    const admin = caller(practiceA, "admin");
    const live = admitted(await dispatch(incoming("pause-live"), new Date()));
    await dispatch({ action: "service_status", workerId: "worker-a", phoneNumbers: ["+12025550110"], storageReady: true, version: "synthetic" }, new Date(Date.now() - 91_000));
    expect((await admin.getConfig({ locationId: locationA })).service.status).toBe("offline");
    await dispatch({ action: "service_status", workerId: "worker-a", phoneNumbers: ["+12025550110"], storageReady: true, version: "synthetic" }, new Date());
    await admin.startTest({ locationId: locationA, expectedRevision: 1, callerNumber: "+12025550199" });
    const test = admitted(await dispatch(incoming("pause-test"), new Date()));
    await admin.pause({ locationId: locationA });
    expect(await dispatch({ action: "heartbeat", ...owner(live) }, new Date())).toEqual({ status: "stop", reason: "receptionist_disabled" });
    expect(await dispatch({ action: "heartbeat", ...owner(test) }, new Date())).toEqual({ status: "stop", reason: "receptionist_disabled" });
    expect((await admin.getConfig({ locationId: locationA })).testWindow).toBeNull();
    expect(await usage()).toMatchObject({ activeCount: 2, reservedSeconds: 600 });
  });

  it("enforces active tenant assignments, audits notes and follow-up, and filters a staff inbox", async () => {
    const call = admitted(await dispatch(incoming("staff-followup"), new Date()));
    await dispatch({ action: "event", ...owner(call), eventId: "request", event: { type: "appointment_request", callerName: "Searchable Synthetic Caller", callbackNumber: null, petName: null, body: "Request a visit next week" } }, new Date());
    const frontDesk = caller(practiceA, "front_desk");
    await expect(frontDesk.assignCall({ id: call.callId, assigneeId: staffIds.get(`${practiceB}:admin`)! })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(frontDesk.assignCall({ id: call.callId, assigneeId: staffIds.get(`${practiceA}:viewer`)! })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await frontDesk.assignCall({ id: call.callId, assigneeId: staffIds.get(`${practiceA}:front_desk`)! });
    await frontDesk.addNote({ id: call.callId, body: "Called back; left a message." });
    await frontDesk.updateFollowup({ id: call.callId, status: "in_progress" });
    expect((await frontDesk.listCalls({ search: "Searchable", assignment: "mine", intent: "appointment_request" })).total).toBe(1);
    expect((await frontDesk.listCalls({ search: "Searchable%" })).total).toBe(0);
    await expect(caller(practiceB, "admin").addNote({ id: call.callId, body: "Not authorized" })).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(caller(practiceA, "viewer").addNote({ id: call.callId, body: "Not authorized" })).rejects.toMatchObject({ code: "FORBIDDEN" });
    await dispatch({ action: "complete", ...owner(call), reason: "completed", durationSeconds: 20, usageVerified: true, providerTerminated: true }, new Date());
    await frontDesk.updateFollowup({ id: call.callId, status: "done" });
    expect((await frontDesk.listCalls({ status: "open" })).total).toBe(0);
    expect((await frontDesk.summary()).appointmentRequests).toBe(0);
    await frontDesk.updateFollowup({ id: call.callId, status: "open" });
    const details = await frontDesk.getCall({ id: call.callId });
    expect(details.notes).toMatchObject([{ body: "Called back; left a message.", authorId: staffIds.get(`${practiceA}:front_desk`) }]);
    expect(details.history).toHaveLength(5);
    expect((await frontDesk.summary()).appointmentRequests).toBe(1);
    await db.transaction(async (tx) => {
      await tx.execute(sql.raw(`set local role "${roleName}"`));
      await tx.execute(sql`select set_config('app.current_practice_id', ${practiceB}, true)`);
      expect(await tx.select().from(schema.receptionistActivity)).toHaveLength(0);
    });
  });

  it("requires a connected handoff when a staff destination is configured and rejects a retired line's approval", async () => {
    const admin = caller(practiceA, "admin");
    await admin.pause({ locationId: locationA });
    const initial = await admin.getConfig({ locationId: locationA });
    await admin.saveConfig({ ...initial.config, transferNumber: "+12025550125", expectedRevision: 1 });
    await dispatch({ action: "service_status", workerId: "worker-a", phoneNumbers: ["+12025550110"], storageReady: true, version: "synthetic" }, new Date());
    await admin.startTest({ locationId: locationA, expectedRevision: 2, callerNumber: "+12025550199" });
    const checks = { greeting: true, practiceInformation: true, messageCapture: true, handoff: true } as const;
    async function finishTest(id: string, state: "failed" | "connected") {
      const call = admitted(await dispatch(incoming(id), new Date()));
      const evidence = [
        { type: "transcript", role: "caller", text: "A synthetic test request", itemId: "caller" },
        { type: "transcript", role: "assistant", text: "I will take a message", itemId: "assistant" },
        { type: "message", callerName: "Synthetic Caller", callbackNumber: null, petName: null, body: "Please call back" },
        { type: "transfer", state },
      ] as const;
      for (let index = 0; index < evidence.length; index++) await dispatch({ action: "event", ...owner(call), eventId: `test-${index}`, event: evidence[index]! }, new Date());
      await dispatch({ action: "complete", ...owner(call), reason: state === "connected" ? "transferred" : "completed", durationSeconds: 15, usageVerified: true, providerTerminated: true }, new Date());
      return call;
    }
    const failed = await finishTest("handoff-failed", "failed");
    await expect(admin.approveTest({ locationId: locationA, expectedRevision: 2, callId: failed.callId, checks })).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
    const connected = await finishTest("handoff-connected", "connected");
    await admin.approveTest({ locationId: locationA, expectedRevision: 2, callId: connected.callId, checks });
    expect((await admin.getConfig({ locationId: locationA })).readiness.canPublish).toBe(true);
    vi.stubEnv("RECEPTIONIST_PHONE_BINDINGS", JSON.stringify([{ phoneNumber: "+12025550113", practiceId: practiceA, locationId: locationA }]));
    await dispatch({ action: "service_status", workerId: "worker-a", phoneNumbers: ["+12025550113"], storageReady: true, version: "synthetic" }, new Date());
    const changedLine = await admin.getConfig({ locationId: locationA });
    expect(changedLine.approvedTest).toBeNull();
    expect(changedLine.readiness.canPublish).toBe(false);
    await expect(admin.publish({ locationId: locationA, expectedRevision: 2 })).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
  });

  it("limits service status visibility to its bound practice and surfaces unsettled calls without releasing allowance", async () => {
    await dispatch({ action: "service_status", workerId: "private-worker", phoneNumbers: ["+12025550110"], storageReady: true, version: "synthetic" }, new Date());
    const publicStatus = await caller(practiceA, "front_desk").listLocations();
    expect(publicStatus.find((row) => row.id === locationA)?.service).toMatchObject({ status: "online", storageReady: true });
    expect(JSON.stringify(publicStatus)).not.toContain("private-worker");
    expect((await caller(practiceB, "front_desk").listLocations())[0]?.service.status).toBe("offline");
    await db.transaction(async (tx) => {
      await tx.execute(sql.raw(`set local role "${roleName}"`));
      await tx.execute(sql`select set_config('app.current_practice_id', ${practiceB}, true)`);
      expect(await tx.select().from(schema.receptionistServiceStatus)).toHaveLength(0);
    });
    const call = admitted(await dispatch(incoming("unsettled", "+12025550110", "private-worker"), new Date(Date.now() - 100_000)));
    const status = await caller(practiceA, "admin").getConfig({ locationId: locationA });
    expect(status.readiness.checks.find((check) => check.id === "recovery")?.status).toBe("needed");
    expect((await caller(practiceA, "front_desk").listCalls({ intent: "attention" })).items[0]?.id).toBe(call.callId);
    expect(await usage()).toMatchObject({ activeCount: 1, reservedSeconds: 300 });
  });

  it("inspects only the exact owned recovery call without extending leases or exposing proofs", async () => {
    const call = admitted(await dispatch(incoming("inspect-owned")));
    const [before] = await db.select().from(schema.receptionistCalls);
    expect(await dispatch({ action: "inspect_recovery", callId: call.callId, workerId: "another-worker" }, at(4))).toEqual({ status: "rejected", reason: "call_not_owned" });
    const inspection = await dispatch({ action: "inspect_recovery", callId: call.callId, workerId: "worker-a" }, at(4));
    expect(inspection).toEqual({ status: "recovery_inspection", callId: call.callId, providerCallId: "inspect-owned", startedAt: now.toISOString(), maxCallSeconds: 300, callStatus: "active", leaseExpiresAt: before.leaseExpiresAt.toISOString() });
    expect(inspection).not.toHaveProperty("leaseHash");
    expect(inspection).not.toHaveProperty("leaseToken");
    expect(await db.select().from(schema.receptionistCalls)).toEqual([before]);
  });

  it("claims only an expired exact worker call and preserves a stable claim across lost acknowledgements", async () => {
    const call = admitted(await dispatch(incoming("operator-claim")));
    const proof = randomBytes(32).toString("hex");
    const claim = { action: "claim_recovery", callId: call.callId, workerId: "worker-a", leaseToken: proof } as const;
    expect(await dispatch(claim, at(89))).toEqual({ status: "rejected", reason: "call_lease_active" });
    expect(await dispatch({ ...claim, workerId: "wrong-worker" }, at(91))).toEqual({ status: "rejected", reason: "call_not_owned" });
    const claimed = await dispatch(claim, at(91));
    expect(claimed).toMatchObject({ status: "recovery_claimed", callId: call.callId, leaseToken: proof, providerCallId: "operator-claim" });
    expect(await dispatch(claim, at(92))).toMatchObject({ status: "recovery_claimed", leaseToken: proof, leaseExpiresAt: at(182).toISOString() });
    expect(await dispatch({ ...claim, leaseToken: randomBytes(32).toString("hex") }, at(93))).toEqual({ status: "rejected", reason: "call_lease_active" });
    expect(await dispatch({ action: "recover", workerId: "worker-a", limit: 10 }, at(93))).toEqual({ status: "recovery", calls: [] });
    expect(await dispatch({ action: "complete", ...owner(call), reason: "recovered", usageVerified: false, providerTerminated: true }, at(93))).toEqual({ status: "rejected", reason: "call_not_owned" });
    expect(await usage()).toMatchObject({ activeCount: 1, reservedSeconds: 300, usedSeconds: 0 });
    const evidence = { action: "event", callId: call.callId, workerId: "worker-a", leaseToken: proof, eventId: "operator-proof", event: { type: "reconciliation", outcome: "transferred", evidenceReference: "synthetic-provider-review-001" } } as const;
    expect(await dispatch(evidence, at(94))).toEqual({ status: "recorded" });
    expect(await dispatch(evidence, at(95))).toEqual({ status: "duplicate" });
    expect(await dispatch({ action: "complete", callId: call.callId, workerId: "worker-a", leaseToken: proof, reason: "transferred", usageVerified: false, durationSeconds: 300, providerTerminated: true }, at(96))).toEqual({ status: "completed" });
    expect(await dispatch(claim, at(97))).toEqual({ status: "completed" });
    expect(await dispatch({ ...claim, workerId: "wrong-worker" }, at(97))).toEqual({ status: "rejected", reason: "call_not_owned" });
    expect(await dispatch(evidence, at(97))).toEqual({ status: "duplicate" });
    expect(await usage()).toMatchObject({ activeCount: 0, reservedSeconds: 0, usedSeconds: 300 });
    const detail = await caller(practiceA, "front_desk").getCall({ id: call.callId });
    expect(detail.events[0]?.event).toEqual(evidence.event);
  });

  it("does not accept operator outcome evidence through an active live-call lease", async () => {
    const call = admitted(await dispatch(incoming("no-reconciliation-on-live")));
    expect(await dispatch({ action: "event", ...owner(call), eventId: "premature-operator-proof", event: { type: "reconciliation", outcome: "terminated", evidenceReference: "synthetic-reference" } }, at(1))).toEqual({ status: "rejected", reason: "recovery_claim_required" });
    expect(await db.select().from(schema.receptionistEvents)).toHaveLength(0);
    const proof = randomBytes(32).toString("hex");
    const claims = await Promise.all(Array.from({ length: 5 }, () => dispatch({ action: "claim_recovery", callId: call.callId, workerId: "worker-a", leaseToken: proof }, at(91))));
    expect(claims.every((result) => result.status === "recovery_claimed" && result.leaseToken === proof)).toBe(true);
    expect(await db.select().from(schema.receptionistCalls)).toHaveLength(1);
    expect(await usage()).toMatchObject({ activeCount: 1, reservedSeconds: 300 });
  });

  it("requires a recent healthy worker for every connected line before testing or publishing", async () => {
    vi.stubEnv("RECEPTIONIST_PHONE_BINDINGS", JSON.stringify([
      { phoneNumber: "+12025550110", practiceId: practiceA, locationId: locationA },
      { phoneNumber: "+12025550113", practiceId: practiceA, locationId: locationA },
    ]));
    const admin = caller(practiceA, "admin");
    await admin.pause({ locationId: locationA });
    const input = { locationId: locationA, expectedRevision: 1 };
    const pulse = (phoneNumber: string, storageReady: boolean) => dispatch({ action: "service_status", workerId: "worker-a", phoneNumbers: [phoneNumber], storageReady, version: "synthetic" }, new Date());
    await pulse("+12025550110", true);
    const partial = await admin.getConfig({ locationId: locationA });
    expect(partial.service).toMatchObject({ status: "offline", storageReady: false });
    expect(partial.readiness).toMatchObject({ canTest: false, canPublish: false });
    expect(partial.readiness.checks.find((check) => check.id === "content")?.detail).toBe("Approved practice information is saved for this draft");
    await expect(admin.startTest({ ...input, callerNumber: "+12025550199" })).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
    await expect(admin.publish(input)).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
    await pulse("+12025550113", true);
    expect((await admin.getConfig({ locationId: locationA })).service).toMatchObject({ status: "online", storageReady: true });
    await admin.startTest({ ...input, callerNumber: "+12025550199" });
    const call = admitted(await dispatch(incoming("every-line-health-test"), new Date()));
    const events = [
      { type: "transcript", role: "caller", text: "Synthetic test call", itemId: "caller" },
      { type: "transcript", role: "assistant", text: "I can take a message", itemId: "assistant" },
      { type: "message", callerName: "Synthetic Caller", callbackNumber: null, petName: null, body: "Synthetic callback request" },
    ] as const;
    for (let index = 0; index < events.length; index++) await dispatch({ action: "event", ...owner(call), eventId: `line-health-${index}`, event: events[index]! }, new Date());
    await dispatch({ action: "complete", ...owner(call), reason: "completed", durationSeconds: 15, usageVerified: true, providerTerminated: true }, new Date());
    await admin.approveTest({ ...input, callId: call.callId, checks: { greeting: true, practiceInformation: true, messageCapture: true, handoff: true } });
    const healthy = await admin.getConfig({ locationId: locationA });
    expect(healthy.readiness).toMatchObject({ canTest: true, canPublish: true });
    expect(healthy.readiness.checks.find((check) => check.id === "test")?.detail).toBe("This exact draft has a completed and approved test call");
    await pulse("+12025550113", false);
    const unhealthy = await admin.getConfig({ locationId: locationA });
    expect(unhealthy.service).toMatchObject({ status: "offline", storageReady: false });
    expect(unhealthy.readiness).toMatchObject({ canTest: false, canPublish: false });
    await expect(admin.publish(input)).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
  });

  it.each(["add", "remove", "move"] as const)("requires a new test and publication after a phone binding %s", async (change) => {
    const baseBindings = [
      { phoneNumber: "+12025550110", practiceId: practiceA, locationId: locationA },
      { phoneNumber: "+12025550113", practiceId: practiceA, locationId: locationA },
      { phoneNumber: "+12025550111", practiceId: practiceA, locationId: locationA2 },
    ];
    vi.stubEnv("RECEPTIONIST_PHONE_BINDINGS", JSON.stringify(baseBindings));
    const admin = caller(practiceA, "admin");
    const input = { locationId: locationA, expectedRevision: 1 };
    const checks = { greeting: true, practiceInformation: true, messageCapture: true, handoff: true } as const;
    async function pulse(phoneNumbers: string[]) {
      await dispatch({ action: "service_status", workerId: "worker-a", phoneNumbers, storageReady: true, version: "synthetic" }, new Date());
    }
    async function testAndApprove(id: string) {
      await admin.startTest({ ...input, callerNumber: "+12025550199" });
      const call = admitted(await dispatch(incoming(id), new Date()));
      const events = [
        { type: "transcript", role: "caller", text: "Synthetic phone setup test", itemId: "caller" },
        { type: "transcript", role: "assistant", text: "I can take a message", itemId: "assistant" },
        { type: "message", callerName: "Synthetic Caller", callbackNumber: null, petName: null, body: "Synthetic callback request" },
      ] as const;
      for (let index = 0; index < events.length; index++) await dispatch({ action: "event", ...owner(call), eventId: `${id}-${index}`, event: events[index]! }, new Date());
      await dispatch({ action: "complete", ...owner(call), reason: "completed", durationSeconds: 15, usageVerified: true, providerTerminated: true }, new Date());
      await admin.approveTest({ ...input, callId: call.callId, checks });
      return call;
    }
    await pulse(baseBindings.map((binding) => binding.phoneNumber));
    const firstTest = await testAndApprove(`initial-${change}`);
    await admin.publish(input);
    const active = admitted(await dispatch(incoming(`before-${change}`), new Date()));
    const changed = change === "add" ? [...baseBindings, { phoneNumber: "+12025550114", practiceId: practiceA, locationId: locationA }]
      : change === "remove" ? baseBindings.filter((binding) => binding.phoneNumber !== "+12025550113")
      : baseBindings.map((binding) => binding.phoneNumber === "+12025550113" ? { ...binding, locationId: locationA2 } : binding);
    vi.stubEnv("RECEPTIONIST_PHONE_BINDINGS", JSON.stringify(changed));
    await pulse(changed.map((binding) => binding.phoneNumber));
    expect(await dispatch({ action: "heartbeat", ...owner(active) }, new Date())).toEqual({ status: "stop", reason: "receptionist_disabled" });
    expect(await dispatch({ ...incoming(`blocked-${change}`), callerNumber: "+12025550198" }, new Date())).toEqual({ status: "denied", reason: "phone_setup_requires_test" });
    if (change === "add") expect(await dispatch(incoming("unapproved-added-line", "+12025550114"), new Date())).toEqual({ status: "denied", reason: "phone_setup_requires_test" });
    if (change === "move") expect(await dispatch(incoming("unapproved-moved-line", "+12025550113"), new Date())).toEqual({ status: "denied", reason: "phone_setup_requires_test" });
    expect(await usage()).toMatchObject({ activeCount: 1, reservedSeconds: 300 });
    const blocked = await admin.getConfig({ locationId: locationA });
    expect(blocked).toMatchObject({ needsRetest: true, hasUnpublishedChanges: true, approvedTest: null, config: { enabled: true }, readiness: { canPublish: false } });
    expect(blocked.recentTestCalls).toEqual([]);
    expect((await admin.listLocations()).find((row) => row.id === locationA)).toMatchObject({ enabled: true, needsRetest: true, hasUnpublishedChanges: true });
    await expect(admin.publish(input)).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
    await expect(admin.approveTest({ ...input, callId: firstTest.callId, checks })).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
    // Termination evidence still settles the old call normally; changing
    // bindings neither guesses provider outcome nor releases its reservation.
    await dispatch({ action: "complete", ...owner(active), reason: "admission_revoked", durationSeconds: 15, usageVerified: true, providerTerminated: true }, new Date());
    await testAndApprove(`retest-${change}`);
    await admin.publish(input);
    const configuredPhones = changed.filter((binding) => binding.locationId === locationA).map((binding) => binding.phoneNumber).sort();
    const [config] = await db.select().from(schema.receptionistConfigs).where(and(eq(schema.receptionistConfigs.practiceId, practiceA), eq(schema.receptionistConfigs.locationId, locationA)));
    expect(config.publishedPhoneNumbers).toEqual(configuredPhones);
    expect(await admin.getConfig({ locationId: locationA })).toMatchObject({ needsRetest: false, hasUnpublishedChanges: false, approvedTest: { revision: 1 } });
    const after = admitted(await dispatch(incoming(`after-${change}`), new Date()));
    const [afterRow] = await db.select().from(schema.receptionistCalls).where(eq(schema.receptionistCalls.id, after.callId));
    expect(afterRow.mode).toBe("live");
    expect(afterRow.configSnapshot?.phoneNumbers).toEqual(configuredPhones);
  });

});
