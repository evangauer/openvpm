import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import postgres from "postgres";
import { drizzle } from "drizzle-orm/postgres-js";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import * as schema from "@openpims/db";
import type { Database } from "@openpims/db/client";
import { computeActivationRecovery } from "@/lib/admin/activation-recovery";
import { computeActivationFunnel } from "@/lib/admin/activation-funnel";
import { computeJourneyFunnel } from "@/lib/admin/journey-funnel";
import {
  projectActivationMilestone,
  reconcileConversionMilestones,
} from "@/lib/conversion-milestones";
import { reconcileRegistrationFirstTouches } from "@/lib/funnel-events-server";

// The unit tests check the text of these queries. This runs them, because the
// mistakes that matter are in what they count.
const integration =
  process.env.FUNNEL_REPORTS_DB_INTEGRATION === "1"
    ? describe.sequential
    : describe.skip;

const MINUTE = 60 * 1000;
const DAY = 24 * 60 * MINUTE;

integration("signup and activation reports (PostgreSQL)", () => {
  const name = "openpims_funnel_" + randomUUID().replaceAll("-", "");
  let admin: ReturnType<typeof postgres>;
  let client: ReturnType<typeof postgres> | undefined;
  let db: Database;

  beforeAll(async () => {
    const url = new URL(process.env.DATABASE_URL!);
    if (!["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)) {
      throw new Error("This fixture requires a local database");
    }
    admin = postgres(url.toString(), { max: 1 });
    url.pathname = "/" + name;
    url.search = "";
    await admin.unsafe('create database "' + name + '"');
    execFileSync("pnpm", ["--filter", "@openpims/db", "db:migrate"], {
      cwd: resolve(process.cwd(), "../.."),
      env: { ...process.env, DATABASE_URL: url.toString() },
      stdio: "pipe",
    });
    client = postgres(url.toString(), { max: 2, prepare: false });
    db = drizzle(client, { schema }) as unknown as Database;
  }, 180_000);

  afterAll(async () => {
    await client?.end({ timeout: 5 });
    await admin.unsafe('drop database if exists "' + name + '" with (force)');
    await admin.end({ timeout: 5 });
  });

  afterEach(async () => {
    await db.delete(schema.funnelEvents);
    await db.delete(schema.appointments);
    await db.delete(schema.patients);
    await db.delete(schema.locations);
    await db.delete(schema.clients);
    await db.delete(schema.practiceConversionMilestones);
    await db.delete(schema.practices);
  });

  type Event = {
    /** Milliseconds after the visitor's first event. */
    at?: number;
    event: string;
    path?: string;
    metadata?: Record<string, unknown>;
  };

  /** One visitor's stored events, starting two days ago. */
  async function visitor(events: Event[], id = randomUUID()): Promise<string> {
    const start = Date.now() - 2 * DAY;
    await db.insert(schema.funnelEvents).values(
      events.map(({ at = 0, event, path, metadata }) => ({
        eventName: event,
        anonymousId: id,
        path,
        metadata: metadata ?? {},
        createdAt: new Date(start + at),
      })),
    );
    return id;
  }

  async function clinic(input: {
    funnelId?: string;
    settings?: Record<string, unknown>;
    card?: boolean;
    activated?: boolean;
  } = {}): Promise<string> {
    const createdAt = new Date(Date.now() - DAY);
    const [practice] = await db
      .insert(schema.practices)
      .values({
        name: "Synthetic Clinic",
        createdAt,
        settings: {
          ...input.settings,
          ...(input.funnelId
            ? { acquisition: { funnelId: input.funnelId } }
            : {}),
        },
      })
      .returning();
    const practiceId = practice!.id;
    await db.insert(schema.locations).values({ practiceId, name: "Main", isPrimary: true });
    await db.insert(schema.practiceConversionMilestones).values([
      {
        practiceId,
        milestone: "registered" as const,
        occurredAt: createdAt,
        evidenceSource: "practice_created" as const,
        evidenceKey: `practice:${practiceId}`,
      },
      ...(input.card
        ? [
            {
              practiceId,
              milestone: "payment_method_collected" as const,
              occurredAt: createdAt,
              evidenceSource: "stripe_webhook" as const,
              evidenceKey: `stripe:synthetic_${practiceId}`,
            },
          ]
        : []),
      ...(input.activated
        ? [
            {
              practiceId,
              milestone: "activated" as const,
              occurredAt: createdAt,
              evidenceSource: "product_records" as const,
              evidenceKey: `client:${practiceId}|appointment:${practiceId}`,
            },
          ]
        : []),
    ]);
    return practiceId;
  }

  async function addClient(practiceId: string): Promise<string> {
    const [row] = await db
      .insert(schema.clients)
      .values({ practiceId, firstName: "Synthetic", lastName: "Owner" })
      .returning();
    return row!.id;
  }

  const journeyTotals = async () => (await computeJourneyFunnel(db, 30)).totals;

  describe("visitor journeys", () => {
    it("counts the first screen when it is stored before the arrival", async () => {
      await visitor([
        { event: "build_scene_viewed", path: "/start", metadata: { scene: "welcome" } },
        { at: 5, event: "signup_land", path: "/start" },
      ]);
      await visitor([
        { event: "signup_profile_viewed", path: "/register" },
        { at: 5, event: "signup_land", path: "/register" },
      ]);

      expect(await journeyTotals()).toMatchObject({
        visitors: 2,
        buildLand: 1,
        buildWelcome: 1,
        registerLand: 1,
        signupProfileViewed: 1,
      });
    });

    it("counts builder visitors who have scene views but no arrival event", async () => {
      await visitor([
        { event: "visit", path: "/" },
        { at: MINUTE, event: "build_scene_viewed", path: "/start", metadata: { scene: "brand" } },
        { at: 3 * MINUTE, event: "build_scene_viewed", path: "/start", metadata: { scene: "gate" } },
      ]);
      await visitor([
        { event: "build_scene_viewed", path: "/start", metadata: { scene: "gate" } },
      ]);

      expect(await journeyTotals()).toMatchObject({
        visitors: 2,
        buildLand: 2,
        buildBrand: 1,
        buildGate: 2,
      });
    });

    it("does not count a server-repaired touch as a browser arrival", async () => {
      await visitor([
        { event: "signup_land", path: "/register", metadata: { serverFallback: true } },
      ]);

      expect(await journeyTotals()).toMatchObject({ visitors: 1, registerLand: 0 });
    });

    it("counts each visitor's attempt once, and as a success only with a clinic", async () => {
      const registered = await visitor([
        { event: "signup_land", path: "/start" },
        { at: MINUTE, event: "build_gate_submitted", path: "/start" },
        { at: MINUTE + 5, event: "signup_submitted", path: "/start" },
      ]);
      await clinic({ funnelId: registered, settings: { buildFlow: {} } });
      await visitor([
        { event: "signup_land", path: "/register" },
        { at: MINUTE, event: "signup_submitted", path: "/register" },
        { at: 2 * MINUTE, event: "signup_submitted", path: "/register" },
      ]);

      expect(await journeyTotals()).toMatchObject({
        signupSubmitted: 2,
        submittedAndRegistered: 1,
        buildSubmitted: 1,
        buildRegistered: 1,
        registerSubmitted: 1,
        registerRegistered: 0,
        registrations: 1,
      });
    });

    it("reports search and AI assistant visitors by how they first arrived", async () => {
      const assistant = await visitor([
        { event: "visit", path: "/", metadata: { utm_source: "chatgpt.com", utm_medium: "ai-assistant" } },
        { at: MINUTE, event: "signup_land", path: "/register" },
      ]);
      await clinic({ funnelId: assistant, activated: true });
      // The demo stores two events per arrival; only one carries the source.
      await visitor([
        { event: "demo_gate_viewed", path: "/login" },
        { at: 8, event: "demo_land", path: "/login", metadata: { utm_medium: "organic" } },
      ]);
      // Came directly, then through search the next day.
      await visitor([
        { event: "visit", path: "/" },
        { at: DAY, event: "visit", path: "/", metadata: { utm_medium: "organic" } },
      ]);

      expect(await journeyTotals()).toMatchObject({
        visitors: 3,
        aiEntry: 1,
        aiRegistrations: 1,
        aiActivations: 1,
        organicEntry: 1,
        organicRegistrations: 0,
      });
    });

    it("reports as repairable exactly the registrations the repair fixes", async () => {
      await clinic({
        funnelId: await visitor([
          { event: "build_scene_viewed", path: "/start", metadata: { scene: "gate" } },
        ]),
      });
      await clinic({ funnelId: randomUUID() });

      expect((await journeyTotals()).repairableAttributionGaps).toBe(1);
      expect(await reconcileRegistrationFirstTouches(db)).toMatchObject({
        validFunnelIdMissingTouchRepaired: 1,
      });
      expect((await journeyTotals()).repairableAttributionGaps).toBe(0);
    });
  });

  describe("clinic progress", () => {
    it("requires the booked patient and its own client, and repairs stale activation", async () => {
      const practiceId = await clinic({ activated: true, card: true });
      const unrelated = await addClient(practiceId);
      const clientId = await addClient(practiceId);
      const [patient] = await db.insert(schema.patients).values({
        practiceId, clientId, name: "Pippin", species: "canine",
      }).returning();
      const patientId = patient!.id;
      const startTime = new Date(Date.now() + DAY);
      const slot = { practiceId, startTime, endTime: new Date(+startTime + 30 * MINUTE) };
      await db.insert(schema.appointments).values([
        slot, { ...slot, clientId }, { ...slot, patientId },
        { ...slot, patientId, clientId: unrelated },
      ]);
      expect(await projectActivationMilestone(db, practiceId)).toBe(false);
      expect((await reconcileConversionMilestones(db)).activationsRepaired).toBe(1);
      const before = await computeActivationFunnel(db, 30);
      expect(before.totals).toMatchObject({ activated: 0, paymentMethodCollected: 1 });
      expect(before.stalls.clientNoAppointment).toBe(1);
      expect((await computeActivationRecovery(db))[0]?.realAppointmentCount).toBe(0);
      expect(before.dataQuality.missingActivationMilestones).toBe(0);

      const [linked] = await db.insert(schema.appointments)
        .values({ ...slot, patientId, clientId }).returning();
      expect((await computeActivationFunnel(db, 30)).dataQuality.missingActivationMilestones).toBe(1);
      expect(await projectActivationMilestone(db, practiceId)).toBe(true);
      const [evidence] = await client!`
        select evidence_key, occurred_at from practice_conversion_milestones
        where practice_id = ${practiceId} and milestone = 'activated'
      `;
      expect(evidence!.evidence_key).toBe(`client:${clientId}|appointment:${linked!.id}`);
      expect(new Date(evidence!.occurred_at)).toEqual(linked!.createdAt);
      expect((await computeActivationRecovery(db))[0]?.realAppointmentCount).toBe(1);
      expect(await projectActivationMilestone(db, practiceId)).toBe(false);
      await client!`update appointments set deleted_at = now() where id = ${linked!.id}`;
      await reconcileConversionMilestones(db);
      expect((await computeActivationFunnel(db, 30)).totals.activated).toBe(1);
      expect((await reconcileConversionMilestones(db)).activationsRepaired).toBe(0);
    });

    it("rejects sample records on any side and replaces earlier unrelated evidence", async () => {
      const practiceId = await clinic({ activated: true });
      const clientId = await addClient(practiceId);
      const [pet] = await db.insert(schema.patients).values({
        practiceId, clientId, name: "Pippin", species: "canine",
      }).returning();
      const [visit] = await db.insert(schema.appointments).values({
        practiceId, clientId, patientId: pet!.id,
        startTime: new Date(), endTime: new Date(Date.now() + 30 * MINUTE),
      }).returning();
      expect((await reconcileConversionMilestones(db)).activationsRepaired).toBe(1);
      const [row] = await client!`
        select evidence_key, occurred_at from practice_conversion_milestones
        where practice_id = ${practiceId} and milestone = 'activated'
      `;
      expect(row!.evidence_key).toBe(`client:${clientId}|appointment:${visit!.id}`);
      expect(new Date(row!.occurred_at)).toEqual(visit!.createdAt);
      for (const demoData of [
        { patientIds: [pet!.id] }, { clientIds: [clientId] }, { appointmentIds: [visit!.id] },
      ]) {
        await client!`update practices set settings = ${JSON.stringify({ demoData })}::text::jsonb
          where id = ${practiceId}`;
        expect(await projectActivationMilestone(db, practiceId)).toBe(false);
        await reconcileConversionMilestones(db);
        expect((await computeActivationFunnel(db, 30)).totals.activated).toBe(0);
      }
    });

    it("treats a real client as proof that the clinic reached its workspace", async () => {
      await addClient(await clinic({ card: true }));

      const { totals, stalls } = await computeActivationFunnel(db, 30);
      expect(totals).toMatchObject({ signups: 1, reachedWorkspace: 1 });
      expect(stalls).toEqual({
        beforeWorkspaceNoCard: 0,
        beforeWorkspaceWithCard: 0,
        workspaceNoClient: 0,
        clientNoAppointment: 1,
        pendingActivation: 0,
      });
    });

    it("places every clinic that has not activated at exactly one step", async () => {
      const opened = {
        onboardingState: { workspaceOpenedAt: new Date().toISOString() },
      };
      await clinic();
      await clinic({ card: true });
      await clinic({ card: true, settings: opened });
      await clinic({ card: true, activated: true });
      // Sample clients are not evidence of use.
      const sample = await clinic({ card: true });
      const sampleClient = await addClient(sample);
      await client!`
        update practices
        set settings = jsonb_build_object(
          'demoData', jsonb_build_object('clientIds', jsonb_build_array(${sampleClient}::text))
        )
        where id = ${sample}
      `;

      const { totals, stalls } = await computeActivationFunnel(db, 30);
      expect(totals).toMatchObject({
        signups: 5,
        reachedWorkspace: 2,
        activated: 1,
      });
      expect(stalls).toEqual({
        beforeWorkspaceNoCard: 1,
        beforeWorkspaceWithCard: 2,
        workspaceNoClient: 1,
        clientNoAppointment: 0,
        pendingActivation: 0,
      });
      expect(stalls.beforeWorkspaceNoCard + stalls.beforeWorkspaceWithCard).toBe(
        totals.signups - totals.reachedWorkspace,
      );
    });
  });
});
