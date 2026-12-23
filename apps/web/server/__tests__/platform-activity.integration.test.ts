import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import postgres from "postgres";
import { drizzle } from "drizzle-orm/postgres-js";
import { eq, sql } from "drizzle-orm";
import { describe, expect, it, vi } from "vitest";
import * as schema from "@openpims/db";
import type { Database } from "@openpims/db/client";
import { loadCommunityCheckins, saveCheckin } from "@/lib/community/checkins";
import { recordActivity } from "@/lib/activity/user-activity";
import { loadPlatformActivity } from "@/lib/admin/platform-activity";
import { loadSelfHostedInstanceSummary } from "@/lib/admin/self-hosted-instances";
import { buildLocalTelemetryPayload } from "@/lib/telemetry/collect";
import { recordTelemetryPing } from "@/lib/telemetry/ingest";
import { telemetryPingSchema } from "@/lib/telemetry/payload";
import { sendTelemetryIfDue } from "@/lib/telemetry/send";
import { createRouter, protectedProcedure } from "@/server/trpc";

const integration =
  process.env.PLATFORM_ACTIVITY_DB_INTEGRATION === "1" ? describe : describe.skip;

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

function confirmed(country: string) {
  return {
    onboardingState: {
      jurisdictionCountry: country,
      jurisdictionSelectedAt: "2026-11-01T00:00:00.000Z",
      jurisdictionSource: "registration",
    },
  };
}

integration("adoption reporting and anonymous usage statistics (PostgreSQL)", () => {
  it("records activity, reports it by country, and sends one anonymous ping a day", async () => {
    const url = new URL(process.env.DATABASE_URL!);
    if (!["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)) {
      throw new Error("This fixture requires a local database");
    }
    const name = "openpims_activity_" + randomUUID().replaceAll("-", "");
    const admin = postgres(url.toString(), { max: 1 });
    url.pathname = "/" + name;
    url.search = "";
    await admin.unsafe('create database "' + name + '"');
    let client: ReturnType<typeof postgres> | undefined;
    try {
      execFileSync("pnpm", ["--filter", "@openpims/db", "db:migrate"], {
        cwd: resolve(process.cwd(), "../.."),
        env: { ...process.env, DATABASE_URL: url.toString() },
        stdio: "pipe",
      });
      client = postgres(url.toString(), { max: 4, prepare: false });
      const db = drizzle(client, { schema }) as unknown as Database;
      const now = new Date();

      // Anonymous check-ins have no dependency on accounts or clinic records.
      const entry = {
        action: "submit", code: randomUUID(), country: "AR",
        activity: "building", mapConsent: false,
      } as const;
      const consented = { ...entry, code: randomUUID(), activity: "running", mapConsent: true } as const;
      expect(await Promise.all([saveCheckin(db, entry), saveCheckin(db, entry)])).toEqual([true, true]);
      expect(await saveCheckin(db, { ...entry, mapConsent: true })).toBe(false);
      expect(await saveCheckin(db, consented)).toBe(true);
      expect(await loadCommunityCheckins(db)).toEqual([{
        country: "AR", exploring: 0, building: 1, piloting: 0, running: 1, mapPermissions: 1,
      }]);
      const remove = { action: "withdraw", code: consented.code } as const;
      expect(await saveCheckin(db, remove)).toBe(true);
      expect(await saveCheckin(db, remove)).toBe(true);
      expect(await saveCheckin(db, consented)).toBe(false);
      expect(await loadCommunityCheckins(db)).toEqual([{
        country: "AR", exploring: 0, building: 1, piloting: 0, running: 0, mapPermissions: 0,
      }]);
      expect(await saveCheckin(db, { ...remove, code: entry.code })).toBe(true);
      expect(await loadCommunityCheckins(db)).toEqual([]);
      const receipts = await db.select().from(schema.communityCheckins);
      expect(receipts).toHaveLength(2);
      for (const row of receipts) {
        expect(row).toEqual({
          receiptHash: expect.stringMatching(/^[a-f0-9]{64}$/),
          country: null, activity: null, mapConsent: false,
        });
      }

      const [gb, unconfirmed, excluded, deleted] = await db
        .insert(schema.practices)
        .values([
          {
            name: "Synthetic GB Clinic",
            country: "GB",
            settings: confirmed("GB"),
            createdAt: new Date(now.getTime() - 2 * DAY),
          },
          {
            name: "Synthetic Legacy Clinic",
            createdAt: new Date(now.getTime() - 60 * DAY),
            lastActiveAt: new Date(now.getTime() - 10 * DAY),
          },
          {
            name: "Internal Test Clinic",
            country: "US",
            settings: { ...confirmed("US"), analyticsExcluded: true },
            lastActiveAt: now,
          },
          {
            name: "Deleted Clinic",
            country: "IE",
            settings: confirmed("IE"),
            deletedAt: now,
            lastActiveAt: now,
          },
        ])
        .returning();
      const users = await db
        .insert(schema.users)
        .values([
          { email: `gb-${name}@example.test`, passwordHash: "x", name: "GB Vet", practiceId: gb!.id },
          { email: `gb2-${name}@example.test`, passwordHash: "x", name: "GB Tech", practiceId: gb!.id },
          {
            email: `legacy-${name}@example.test`,
            passwordHash: "x",
            name: "Legacy",
            practiceId: unconfirmed!.id,
            lastActiveAt: new Date(now.getTime() - 10 * DAY),
          },
          { email: `internal-${name}@example.test`, passwordHash: "x", name: "Ops", practiceId: excluded!.id, lastActiveAt: now },
          { email: `deleted-${name}@example.test`, passwordHash: "x", name: "Gone", practiceId: deleted!.id, lastActiveAt: now },
        ])
        .returning();
      const gbUser = users[0]!;

      // Activity: first touch writes, a touch within the hour does not.
      await recordActivity(db, { userId: gbUser.id, practiceId: gb!.id });
      const [first] = await db
        .select({ at: schema.users.lastActiveAt })
        .from(schema.users)
        .where(eq(schema.users.id, gbUser.id));
      expect(first?.at).toBeInstanceOf(Date);
      const halfHourAgo = new Date(Date.now() - HOUR / 2);
      await db
        .update(schema.users)
        .set({ lastActiveAt: halfHourAgo })
        .where(eq(schema.users.id, gbUser.id));
      await recordActivity(db, { userId: gbUser.id, practiceId: gb!.id });
      const [throttled] = await db
        .select({ at: schema.users.lastActiveAt })
        .from(schema.users)
        .where(eq(schema.users.id, gbUser.id));
      expect(throttled?.at?.getTime()).toBe(halfHourAgo.getTime());
      const [gbPractice] = await db
        .select({ at: schema.practices.lastActiveAt, updatedAt: schema.practices.updatedAt })
        .from(schema.practices)
        .where(eq(schema.practices.id, gb!.id));
      expect(gbPractice?.at).toBeInstanceOf(Date);

      const activity = await loadPlatformActivity(db, new Date());
      expect(activity.users).toEqual({ total: 3, active7d: 1, active30d: 2 });
      expect(activity.practices).toEqual({ total: 2, active7d: 1, active30d: 2 });
      expect(activity.byCountry).toEqual([
        { country: "GB", signups30d: 1, signupsTotal: 1, activePractices7d: 1, activePractices30d: 1 },
        { country: "Unknown", signups30d: 0, signupsTotal: 1, activePractices7d: 0, activePractices30d: 1 },
      ]);

      // Telemetry snapshot: bucketed, sample data excluded, country chosen.
      const [patientClient] = await db
        .insert(schema.clients)
        .values({ practiceId: gb!.id, firstName: "Synthetic", lastName: "Owner" })
        .returning();
      const [patient] = await db
        .insert(schema.patients)
        .values({ practiceId: gb!.id, clientId: patientClient!.id, name: "Biscuit", species: "canine" })
        .returning();
      const [location] = await db
        .insert(schema.locations)
        .values({ practiceId: gb!.id, name: "Main", isPrimary: true })
        .returning();
      const [sampleAppointment, realAppointment] = await db
        .insert(schema.appointments)
        .values([
          {
            practiceId: gb!.id,
            locationId: location!.id,
            patientId: patient!.id,
            clientId: patientClient!.id,
            startTime: new Date(now.getTime() - 2 * DAY),
            endTime: new Date(now.getTime() - 2 * DAY + HOUR / 2),
          },
          {
            practiceId: gb!.id,
            locationId: location!.id,
            patientId: patient!.id,
            clientId: patientClient!.id,
            startTime: new Date(now.getTime() - DAY),
            endTime: new Date(now.getTime() - DAY + HOUR / 2),
          },
        ])
        .returning();
      await db
        .update(schema.practices)
        .set({
          settings: { ...confirmed("GB"), demoData: { appointmentIds: [sampleAppointment!.id], clientIds: [], patientIds: [] } },
        })
        .where(eq(schema.practices.id, gb!.id));
      expect(realAppointment).toBeTruthy();

      const { settings, payload } = await buildLocalTelemetryPayload(db);
      expect(settings.sharingEnabled).toBe(false);
      expect(payload).toMatchObject({
        schemaVersion: 1,
        instanceId: settings.instanceId,
        country: "GB",
        counts: {
          practices: "1-5",
          locations: "1-5",
          staffUsers: "1-5",
          activeUsers30d: "1-5",
          patients: "1-5",
          appointments30d: "1-5",
        },
        modules: { scheduling: true, invoicing: false, scribe: false },
      });
      const serialized = JSON.stringify(payload);
      for (const secret of ["Synthetic", "Biscuit", "example.test", gb!.id, gbUser.id]) {
        expect(serialized).not.toContain(secret);
      }

      // Sending: nothing while off; once on, one attempt per 24 hours.
      const posted: unknown[] = [];
      const okFetch = vi.fn(async (_url: unknown, init?: RequestInit) => {
        posted.push(JSON.parse(String(init?.body)));
        return new Response(null, { status: 202 });
      }) as unknown as typeof fetch;
      const endpoint = "https://stats.example.test/api/telemetry/v1/ping";
      expect(await sendTelemetryIfDue(db, { endpoint, fetchImpl: okFetch })).toBe("not_due");
      expect(okFetch).not.toHaveBeenCalled();
      await db
        .update(schema.telemetrySettings)
        .set({ sharingEnabled: true })
        .where(eq(schema.telemetrySettings.singleton, true));
      expect(await sendTelemetryIfDue(db, { endpoint, fetchImpl: okFetch })).toBe("sent");
      expect(await sendTelemetryIfDue(db, { endpoint, fetchImpl: okFetch })).toBe("not_due");
      expect(okFetch).toHaveBeenCalledTimes(1);
      const ping = telemetryPingSchema.parse(posted[0]);
      expect(ping.instanceId).toBe(settings.instanceId);
      await db.execute(sql`update telemetry_settings set last_attempt_at = now() - interval '25 hours'`);
      const failingFetch = vi.fn(async () => {
        throw new Error("offline");
      }) as unknown as typeof fetch;
      expect(await sendTelemetryIfDue(db, { endpoint, fetchImpl: failingFetch })).toBe("failed");
      const [afterFailure] = await db.select().from(schema.telemetrySettings);
      expect(afterFailure?.lastStatus).toBe("failed");
      expect(afterFailure?.lastSentAt).toBeInstanceOf(Date);

      // Cloud side: upsert keyed by instance, summary by country and version.
      await recordTelemetryPing(db, ping);
      await recordTelemetryPing(db, { ...ping, app: { version: "0.2.0", commit: null } });
      await recordTelemetryPing(db, {
        ...ping,
        instanceId: randomUUID(),
        country: null,
        modules: { ...ping.modules, scheduling: false },
      });
      const [stored] = await db
        .select()
        .from(schema.telemetryInstances)
        .where(eq(schema.telemetryInstances.instanceId, ping.instanceId));
      expect(stored?.pingCount).toBe(2);
      expect(stored?.appVersion).toBe("0.2.0");
      expect(stored?.firstSeenAt.getTime()).toBeLessThanOrEqual(stored!.lastSeenAt.getTime());
      const summary = await loadSelfHostedInstanceSummary(db, new Date());
      expect(summary).toMatchObject({ total: 2, active30d: 2, new30d: 2 });
      expect(summary.byCountry).toEqual([
        { country: "GB", instances: 1 },
        { country: "Unknown", instances: 1 },
      ]);
      expect(summary.byVersion).toEqual([
        { version: "0.2.0", instances: 1 },
        { version: "0.1.0", instances: 1 },
      ]);
      expect(summary.modules.find((m) => m.key === "scheduling")?.instances).toBe(1);

      // Real bounded pool: an unused outer tenant transaction must not hold
      // the only connection while an operator read opens its system scope.
      const limited = postgres(url.toString(), { max: 1, prepare: false });
      const limitedDb = drizzle(limited, { schema }) as unknown as Database;
      vi.stubEnv("PLATFORM_ADMIN_EMAILS", "operator@example.test");
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const scopeProbe = sql`select current_setting('app.current_practice_id', true) as practice`;
        const router = createRouter({
          operator: protectedProcedure
            .meta({ platformAdminRead: true })
            .query(() => loadPlatformActivity(limitedDb)),
          tenant: protectedProcedure.query(({ ctx }) => ctx.db.execute(scopeProbe)),
          opted: protectedProcedure
            .meta({ platformAdminRead: true })
            .query(({ ctx }) => ctx.db.execute(scopeProbe)),
        });
        const context = (email: string) => ({
          db: limitedDb,
          session: {
            user: { id: randomUUID(), practiceId: gb!.id, email, role: "admin" },
            expires: "2099-01-01T00:00:00Z",
          },
        });
        const operator = router.createCaller(context("operator@example.test") as never);
        const pages = await Promise.race([
          Promise.all(Array.from({ length: 4 }, () => operator.operator())),
          new Promise<never>((_resolve, reject) => {
            timer = setTimeout(
              () => reject(new Error("Operator reads exhausted a one-connection database pool")),
              5000,
            );
          }),
        ]);
        expect(pages).toHaveLength(4);
        expect(pages[0]!.practices.total).toBe(2);
        // Operator status alone cannot remove scope from a tenant procedure.
        expect(((await operator.tenant()) as unknown as { practice: string }[])[0]!.practice).toBe(gb!.id);
        // Metadata alone cannot remove scope from a non-operator caller.
        const clinic = router.createCaller(context("clinic@example.test") as never);
        expect(((await clinic.opted()) as unknown as { practice: string }[])[0]!.practice).toBe(gb!.id);
        const anonymous = router.createCaller({ db: limitedDb, session: null } as never);
        await expect(anonymous.operator()).rejects.toMatchObject({ code: "UNAUTHORIZED" });
        const [scope] = await limited`select current_setting('app.rls_bypass', true) as bypass`;
        expect([null, ""]).toContain(scope!.bypass);
      } finally {
        if (timer) clearTimeout(timer);
        vi.unstubAllEnvs();
        await limited.end({ timeout: 1 });
      }
    } finally {
      if (client) await client.end();
      await admin.unsafe('drop database if exists "' + name + '" with (force)');
      await admin.end();
    }
  }, 180_000);
});
