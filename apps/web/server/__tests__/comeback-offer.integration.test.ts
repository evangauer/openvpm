import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { eq, sql } from "drizzle-orm";
import postgres from "postgres";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  appointments,
  clients,
  communications,
  locations,
  practices,
  users,
} from "@openpims/db";
import { db } from "@openpims/db/client";

// Who gets this email, and that nobody gets it twice, is decided by queries the
// unit tests mock, so run them on real rows. Only the email itself is a stand-in.
const integration =
  process.env.COMEBACK_OFFER_DB_INTEGRATION === "1"
    ? describe.sequential
    : describe.skip;

type SendResult = {
  success: boolean;
  id?: string;
  error?: string;
  recipientRefused?: true;
};

const mocks = vi.hoisted(() => ({
  sendComebackOfferEmail: vi.fn(),
  alertOps: vi.fn(async () => undefined),
}));
vi.mock("@/lib/email", () => ({
  sendComebackOfferEmail: mocks.sendComebackOfferEmail,
}));
vi.mock("@/lib/alerts", () => ({ alertOps: mocks.alertOps }));

const TRIAL_ENDED = new Date("2026-08-20T15:00:00Z");
const SIGNED_UP = new Date("2026-11-20T15:00:00Z");
/** The daily run, 11 AM Eastern, on a day in January 2027. */
const run = (day: number) => new Date(Date.UTC(2027, 0, day, 16));

integration("come-back offer (PostgreSQL)", () => {
  const name = "openpims_comeback_" + randomUUID().replaceAll("-", "");
  let admin: ReturnType<typeof postgres>;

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
    // The job uses the app's own connection, so point that at the new database.
    vi.stubEnv("DATABASE_URL", url.toString());
    vi.stubEnv(
      "EMAIL_PREFERENCE_IDENTITY_SECRET",
      "synthetic-identity-secret-at-least-32-bytes",
    );
  }, 180_000);

  afterAll(async () => {
    await db.$client.end({ timeout: 5 });
    vi.unstubAllEnvs();
    await admin.unsafe('drop database if exists "' + name + '" with (force)');
    await admin.end({ timeout: 5 });
  });

  beforeEach(async () => {
    vi.clearAllMocks();
    mocks.sendComebackOfferEmail.mockResolvedValue({
      success: true,
      id: "synthetic-email",
    });
    vi.spyOn(console, "info").mockImplementation(() => undefined);
    vi.stubEnv("COMEBACK_OFFER_ACTIVE_AT", "2027-01-05T00:00:00-05:00");
    vi.stubEnv("COMEBACK_OFFER_OTHERS_AT", "");
    await db.execute(sql`truncate practices cascade`);
  });

  /** A free trial that ended without a subscription, unless told otherwise. */
  async function clinic(
    label: string,
    overrides: Partial<typeof practices.$inferInsert> = {},
    options: { verified?: boolean; visits?: "own" | "sample" } = {},
  ) {
    const id = randomUUID();
    await db.insert(practices).values({
      id,
      name: `Synthetic ${label} clinic`,
      billingStatus: "trialing",
      trialEndsAt: TRIAL_ENDED,
      createdAt: new Date("2026-08-06T15:00:00Z"),
      ...overrides,
    });
    await db.insert(locations).values({ practiceId: id, name: "Main", isPrimary: true });
    await db.insert(users).values({
      practiceId: id,
      email: `${label}@example.com`,
      name: "Sam Rivera",
      role: "admin",
      passwordHash: "synthetic",
      emailVerifiedAt: options.verified === false ? null : TRIAL_ENDED,
    });
    if (options.visits) {
      const clientId = randomUUID();
      const appointmentId = randomUUID();
      await db
        .insert(clients)
        .values({ id: clientId, practiceId: id, firstName: "Synthetic", lastName: "Owner" });
      await db.insert(appointments).values({
        id: appointmentId,
        practiceId: id,
        clientId,
        startTime: TRIAL_ENDED,
        endTime: new Date(TRIAL_ENDED.getTime() + 30 * 60 * 1000),
      });
      if (options.visits === "sample") {
        await db
          .update(practices)
          .set({
            settings: {
              demoData: { clientIds: [clientId], appointmentIds: [appointmentId] },
            },
          })
          .where(eq(practices.id, id));
      }
    }
    return id;
  }

  const signedUpOnly = { billingStatus: "none", trialEndsAt: null, createdAt: SIGNED_UP };

  async function send(now: Date, limit?: number) {
    const { sendComebackOffers } = await import("@/lib/growth/comeback-offer");
    mocks.sendComebackOfferEmail.mockClear();
    vi.mocked(console.info).mockClear();
    const tally = await sendComebackOffers(now, limit);
    const [label, line] = vi.mocked(console.info).mock.calls[0] ?? [];
    return {
      tally,
      emailed: mocks.sendComebackOfferEmail.mock.calls.map(([data]) => data.to).sort(),
      log: label === "[comeback-offer]" ? JSON.parse(String(line)) : null,
    };
  }

  const none = { candidates: 0, sent: 0, deduped: 0, suppressed: 0, failed: 0, skipped: 0 };

  it("does nothing until a date is set", async () => {
    await clinic("active", {}, { visits: "own" });
    vi.stubEnv("COMEBACK_OFFER_ACTIVE_AT", "");
    await expect(send(run(5))).resolves.toEqual({ tally: none, emailed: [], log: null });
  });

  it("starts with clinics that did real work, then the rest, once each", async () => {
    const active = await clinic("active", {}, { visits: "own" });
    await clinic("sample-only", {}, { visits: "sample" });
    await clinic("empty");
    await clinic("signed-up", signedUpOnly);

    // The day before, the log already says who is waiting.
    const waiting = { active: 1, tried: 2, registered: 1 };
    await expect(send(run(4))).resolves.toEqual({
      tally: none,
      emailed: [],
      log: {
        waiting,
        leftOut: {},
        thisRun: none,
        allRuns: { emailed: 0, delivered: 0, failed: 0, subscribed: 0 },
      },
    });

    await expect(send(run(5))).resolves.toMatchObject({
      tally: { ...none, candidates: 1, sent: 1 },
      emailed: ["active@example.com"],
      log: { waiting, allRuns: { emailed: 1, delivered: 0, subscribed: 0 } },
    });
    expect(mocks.sendComebackOfferEmail).toHaveBeenCalledWith({
      to: "active@example.com",
      practiceName: "Synthetic active clinic",
      adminName: "Sam Rivera",
      audience: "active",
      when: "last year",
      newSinceThen: true,
      idempotencyKey: `lc:comeback-offer:v1:${active}`,
    });

    // It arrived and the clinic came back. The others wait for their own date.
    await db.update(communications).set({ status: "delivered" });
    await db
      .update(practices)
      .set({ billingStatus: "active", stripeCustomerId: "cus_1", stripeSubscriptionId: "sub_1" })
      .where(eq(practices.id, active));
    await expect(send(run(6))).resolves.toMatchObject({
      tally: none,
      emailed: [],
      log: {
        waiting: { tried: 2, registered: 1 },
        allRuns: { emailed: 1, delivered: 1, failed: 0, subscribed: 1 },
      },
    });

    vi.stubEnv("COMEBACK_OFFER_OTHERS_AT", "2027-01-07T00:00:00-05:00");
    await expect(send(run(7))).resolves.toMatchObject({
      tally: { ...none, candidates: 3, sent: 3 },
      emailed: ["empty@example.com", "sample-only@example.com", "signed-up@example.com"],
    });
    expect(mocks.sendComebackOfferEmail).toHaveBeenCalledWith(
      expect.objectContaining({ to: "sample-only@example.com", audience: "tried" }),
    );
    // Signed up after the role guides came out, so they are not news to it.
    expect(mocks.sendComebackOfferEmail).toHaveBeenCalledWith(
      expect.objectContaining({
        to: "signed-up@example.com",
        audience: "registered",
        newSinceThen: false,
      }),
    );

    await expect(send(run(8))).resolves.toMatchObject({
      tally: none,
      emailed: [],
      log: { waiting: {}, allRuns: { emailed: 4 } },
    });
  });

  it("leaves out clinics it would be wrong to write to, and counts why", async () => {
    vi.stubEnv("COMEBACK_OFFER_OTHERS_AT", "2027-01-05T00:00:00-05:00");
    await clinic("self-host", {
      settings: { onboardingState: { onboardingIntent: "self_host" } },
    });
    await clinic("answered", {
      settings: { growthLead: { stopReasonAt: "2026-08-25T15:00:00Z" } },
    });
    await clinic("unverified", signedUpOnly, { verified: false });
    for (const [label, base, step] of [
      ["last-winback", "trial-winback", 3],
      ["last-checkout-note", "checkout-recovery", 4],
    ] as const) {
      const id = await clinic(label, step === 4 ? signedUpOnly : {});
      await db.insert(communications).values({
        practiceId: id,
        channel: "email",
        direction: "outbound",
        status: "delivered",
        dedupeKey: `lc:${base}:v1:${id}:${step}`,
      });
    }

    // Not earlier clinics that left at all, so not worth counting either.
    await clinic("trial-running", { trialEndsAt: run(20) });
    await clinic("just-ended", { trialEndsAt: new Date("2026-12-15T15:00:00Z") });
    await clinic("just-signed-up", { ...signedUpOnly, createdAt: run(1) });
    await clinic("paying", {
      billingStatus: "active",
      stripeCustomerId: "cus_paying",
      stripeSubscriptionId: "sub_paying",
    });
    await clinic("canceled", { billingStatus: "canceled", stripeCustomerId: "cus_canceled" });
    await clinic("test-clinic", { settings: { analyticsExcluded: true } });
    await clinic("deleted", { deletedAt: TRIAL_ENDED });
    await clinic("held", {
      recoveryHold: true,
      recoveryHoldReason: "Synthetic hold",
      recoveryHoldSetAt: TRIAL_ENDED,
    });

    // An unverified trial still gets it: someone signed in and used it.
    await clinic("unverified-trial", {}, { verified: false });

    await expect(send(run(5))).resolves.toMatchObject({
      emailed: ["unverified-trial@example.com"],
      log: {
        waiting: { tried: 1 },
        leftOut: { self_host: 1, answered: 1, unverified: 1, had_last_note: 2 },
      },
    });
  });

  it("checks again just before each email", async () => {
    await clinic("first", {}, { visits: "own" });
    const later = { createdAt: SIGNED_UP };
    const subscribing = await clinic("subscribing", later, { visits: "own" });
    const answering = await clinic("answering", later, { visits: "own" });
    mocks.sendComebackOfferEmail.mockImplementation(async (): Promise<SendResult> => {
      await db
        .update(practices)
        .set({ billingStatus: "active", stripeCustomerId: "cus_2", stripeSubscriptionId: "sub_2" })
        .where(eq(practices.id, subscribing));
      await db
        .update(practices)
        .set({ settings: { growthLead: { stopReasonAt: "2027-01-05T16:00:01Z" } } })
        .where(eq(practices.id, answering));
      return { success: true, id: "synthetic-email" };
    });

    await expect(send(run(5))).resolves.toMatchObject({
      tally: { ...none, candidates: 3, sent: 1, suppressed: 2 },
      emailed: ["first@example.com"],
    });
    await expect(db.select().from(communications)).resolves.toHaveLength(1);
  });

  it("stops at the daily limit and sends the rest the next day", async () => {
    const left = (day: number) => ({ createdAt: new Date(Date.UTC(2026, 6, day)) });
    await clinic("first", left(1), { visits: "own" });
    const answering = await clinic("answering", left(2), { visits: "own" });
    await clinic("third", left(3), { visits: "own" });
    await clinic("fourth", left(4), { visits: "own" });
    mocks.sendComebackOfferEmail.mockImplementation(async (): Promise<SendResult> => {
      await db
        .update(practices)
        .set({ settings: { growthLead: { stopReasonAt: "2027-01-05T16:00:01Z" } } })
        .where(eq(practices.id, answering));
      return { success: true, id: "synthetic-email" };
    });

    // The clinic that answered gets no email, so it doesn't use up the limit.
    await expect(send(run(5), 2)).resolves.toMatchObject({
      tally: { ...none, candidates: 4, sent: 2, suppressed: 1 },
      emailed: ["first@example.com", "third@example.com"],
    });
    await expect(send(run(6), 2)).resolves.toMatchObject({
      tally: { ...none, candidates: 1, sent: 1 },
      emailed: ["fourth@example.com"],
    });
  });

  it("tries again after an outage, but never an address the provider refused", async () => {
    await clinic("outage", {}, { visits: "own" });
    await clinic("refused", {}, { visits: "own" });
    mocks.sendComebackOfferEmail.mockImplementation(
      async (data: { to: string }): Promise<SendResult> =>
        data.to === "refused@example.com"
          ? { success: false, error: "Invalid `to` field", recipientRefused: true }
          : { success: false, error: "Synthetic outage" },
    );
    await expect(send(run(5))).resolves.toMatchObject({
      tally: { ...none, candidates: 2, failed: 1, suppressed: 1 },
      log: { allRuns: { emailed: 1, failed: 1 } },
    });
    expect(mocks.alertOps).toHaveBeenCalledTimes(1);

    mocks.sendComebackOfferEmail.mockResolvedValue({ success: true, id: "synthetic-email" });
    await expect(send(run(6))).resolves.toMatchObject({
      tally: { ...none, candidates: 1, sent: 1 },
      emailed: ["outage@example.com"],
    });
  });
});
