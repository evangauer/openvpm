import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { eq, sql } from "drizzle-orm";
import postgres from "postgres";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  communications,
  locations,
  practiceConversionMilestones,
  practices,
  users,
} from "@openpims/db";
import { db } from "@openpims/db/client";
import type { OfferSubscription } from "@/lib/billing/first-month-offer";

// Checkout and the daily jobs rely on row locks and hand-written queries that
// the unit tests mock, so run them on real rows. Stripe and email are stand-ins.
const integration =
  process.env.FIRST_MONTH_OFFER_DB_INTEGRATION === "1"
    ? describe.sequential
    : describe.skip;

const mocks = vi.hoisted(() => ({
  retrieve: vi.fn(),
  createSubscriptionCheckoutSession: vi.fn(),
  sendFirstMonthRenewalEmail: vi.fn(async (_data: Record<string, unknown>) => ({
    success: true,
    id: "synthetic-email",
  })),
  sendSetupRecoveryEmail: vi.fn(async (_data: Record<string, unknown>) => ({
    success: true,
    id: "synthetic-email",
  })),
  alertOps: vi.fn(async () => undefined),
}));
vi.mock("@/lib/stripe", () => ({
  createSubscriptionCheckoutSession: mocks.createSubscriptionCheckoutSession,
  createBillingPortalSession: vi.fn(),
  subscriptionStripe: (account: string) => ({
    subscriptions: { retrieve: (id: string) => mocks.retrieve(id, account) },
  }),
}));
vi.mock("@/lib/email", () => ({
  sendFirstMonthRenewalEmail: mocks.sendFirstMonthRenewalEmail,
  sendSetupRecoveryEmail: mocks.sendSetupRecoveryEmail,
}));
vi.mock("@/lib/alerts", () => ({ alertOps: mocks.alertOps }));
vi.mock("@/lib/audit", () => ({ recordAuditLog: vi.fn(async () => undefined) }));

const DAY = 24 * 60 * 60 * 1000;
const STARTED = new Date("2026-12-21T18:00:00Z");
const RENEWS = new Date("2027-01-21T18:00:00Z");
/** The daily run a little over eight days, then four days, before renewal. */
const FIRST_NOTICE_RUN = new Date("2027-01-13T15:00:00Z");
const SECOND_NOTICE_RUN = new Date("2027-01-17T15:00:00Z");

integration("first-month offer (PostgreSQL)", () => {
  const name = "openpims_offer_" + randomUUID().replaceAll("-", "");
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
    vi.stubEnv("HOSTED_BILLING_ENABLED", "true");
    vi.stubEnv("STRIPE_OPENVPM_ACCOUNT_ID", "acct_synthetic");
    vi.stubEnv("STRIPE_PRICE_CLOUD_LOCATION", "price_earlier_account");
    vi.stubEnv("STRIPE_OPENVPM_PRICE_CLOUD_LOCATION", "price_monthly");
    vi.stubEnv("CRON_SECRET", "synthetic-cron-secret");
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
    await db.execute(sql`truncate practices cascade`);
  });

  describe("Checkout for a clinic that has never been billed", () => {
    async function newClinic(overrides: Partial<typeof practices.$inferInsert> = {}) {
      const id = randomUUID();
      const userId = randomUUID();
      await db.insert(practices).values({ id, name: "Synthetic new clinic", ...overrides });
      await db.insert(locations).values({ practiceId: id, name: "Main", isPrimary: true });
      const { subscriptionRouter } = await import("../routers/subscription");
      const { createRouter } = await import("../trpc");
      const { subscription } = createRouter({ subscription: subscriptionRouter }).createCaller({
        db,
        session: {
          user: { id: userId, email: "owner@example.com", name: "Owner", role: "admin", practiceId: id },
        },
      } as never);
      return { id, checkout: () => subscription.createCheckout({ tier: "cloud" }) };
    }

    const savedAccount = async (id: string) =>
      (
        await db
          .select({ account: practices.stripeBillingAccount })
          .from(practices)
          .where(eq(practices.id, id))
      )[0]!.account;

    it("saves the new Stripe account once, even when Checkout is clicked twice", async () => {
      const clinic = await newClinic();
      mocks.createSubscriptionCheckoutSession.mockImplementation(async () => {
        await new Promise((done) => setTimeout(done, 100));
        return { url: "https://checkout.stripe.com/synthetic" };
      });

      await expect(Promise.all([clinic.checkout(), clinic.checkout()])).resolves.toEqual([
        { url: "https://checkout.stripe.com/synthetic" },
        { url: "https://checkout.stripe.com/synthetic" },
      ]);
      expect(mocks.createSubscriptionCheckoutSession).toHaveBeenCalledTimes(2);
      for (const [data] of mocks.createSubscriptionCheckoutSession.mock.calls) {
        expect(data).toMatchObject({
          billingAccount: "openvpm",
          firstMonthOffer: true,
          lineItems: [{ priceId: "price_monthly", quantity: 1 }],
        });
      }
      await expect(savedAccount(clinic.id)).resolves.toBe("openvpm");
    });

    it("gives the offer once a free trial has ended, and not while it runs", async () => {
      mocks.createSubscriptionCheckoutSession.mockResolvedValue({
        url: "https://checkout.stripe.com/synthetic",
      });
      const ended = await newClinic({
        billingStatus: "trialing",
        trialEndsAt: new Date(Date.now() - 30 * DAY),
      });
      const running = await newClinic({
        billingStatus: "trialing",
        trialEndsAt: new Date(Date.now() + 7 * DAY),
      });

      await ended.checkout();
      await running.checkout();
      const [[first], [second]] = mocks.createSubscriptionCheckoutSession.mock.calls as [
        [Record<string, unknown>],
        [Record<string, unknown>],
      ];
      expect(first).toMatchObject({
        practiceId: ended.id,
        billingAccount: "openvpm",
        firstMonthOffer: true,
        trialEnd: null,
        lineItems: [{ priceId: "price_monthly", quantity: 1 }],
      });
      expect(second).toMatchObject({
        practiceId: running.id,
        firstMonthOffer: false,
        trialEnd: expect.any(Date),
      });
      await expect(savedAccount(ended.id)).resolves.toBe("openvpm");
    });

    it("leaves a clinic with earlier billing on the account that holds it", async () => {
      const clinic = await newClinic({
        billingStatus: "canceled",
        stripeCustomerId: "cus_earlier",
      });
      mocks.createSubscriptionCheckoutSession.mockResolvedValue({
        url: "https://checkout.stripe.com/synthetic",
      });

      await clinic.checkout();
      const [data] = mocks.createSubscriptionCheckoutSession.mock.calls[0]!;
      expect(data).toMatchObject({
        customerId: "cus_earlier",
        firstMonthOffer: false,
        lineItems: [{ priceId: "price_earlier_account", quantity: 1 }],
      });
      expect(data).not.toHaveProperty("billingAccount");
      await expect(savedAccount(clinic.id)).resolves.toBeNull();
    });
  });

  /** A paying clinic in its first month, unless told otherwise. */
  async function clinic(
    label: string,
    overrides: Partial<typeof practices.$inferInsert> = {},
    firstPaymentAt: Date = new Date(STARTED.getTime() + 5_000),
  ) {
    const id = randomUUID();
    await db.insert(practices).values({
      id,
      name: `Synthetic ${label} clinic`,
      email: `${label}@example.com`,
      timezone: "America/New_York",
      subscriptionTier: "cloud",
      billingStatus: "active",
      billingCadence: "month",
      stripeBillingAccount: "openvpm",
      stripeCustomerId: `cus_${label}`,
      stripeSubscriptionId: `sub_${label}`,
      billingPeriodStart: STARTED,
      billingPeriodEnd: RENEWS,
      ...overrides,
    });
    await db.insert(practiceConversionMilestones).values({
      practiceId: id,
      milestone: "first_positive_payment",
      occurredAt: firstPaymentAt,
      evidenceSource: "stripe_webhook",
      evidenceKey: `stripe:evt_${label}`,
      amountCents: 99,
      currency: "usd",
    });
    return id;
  }

  describe("renewal notices", () => {
    function subscription(
      overrides: Partial<OfferSubscription> = {},
      quantity = 1,
    ): OfferSubscription {
      return {
        status: "active",
        metadata: { offer: "first_month" },
        start_date: STARTED.getTime() / 1000,
        cancel_at: null,
        cancel_at_period_end: false,
        items: {
          data: [
            {
              quantity,
              current_period_start: STARTED.getTime() / 1000,
              current_period_end: RENEWS.getTime() / 1000,
              price: { id: "price_monthly", unit_amount: 9900, currency: "usd" },
            },
          ],
        },
        ...overrides,
      };
    }

    async function run(now: Date) {
      const { sendFirstMonthRenewalNotices } = await import(
        "@/lib/billing/first-month-renewal-notices"
      );
      return sendFirstMonthRenewalNotices(now);
    }

    const none = { candidates: 0, sent: 0, deduped: 0, suppressed: 0, failed: 0, skipped: 0 };

    it("sends each of the two notices once, and again only when the amount changes", async () => {
      const id = await clinic("first-month");
      mocks.retrieve.mockResolvedValue(subscription());
      const sent = { ...none, candidates: 1, sent: 1 };
      const repeat = { ...none, candidates: 1, deduped: 1 };
      const dayAfter = (now: Date) => new Date(now.getTime() + DAY);

      await expect(run(new Date(FIRST_NOTICE_RUN.getTime() - DAY))).resolves.toEqual(none);
      expect(mocks.retrieve).not.toHaveBeenCalled();

      await expect(run(FIRST_NOTICE_RUN)).resolves.toEqual(sent);
      expect(mocks.retrieve).toHaveBeenCalledWith("sub_first-month", "openvpm");
      await expect(run(dayAfter(FIRST_NOTICE_RUN))).resolves.toEqual(repeat);

      // The clinic opened a second location between the two notices, and a
      // third one after both of them.
      mocks.retrieve.mockResolvedValue(subscription({}, 2));
      await expect(run(SECOND_NOTICE_RUN)).resolves.toEqual(sent);
      await expect(run(dayAfter(SECOND_NOTICE_RUN))).resolves.toEqual(repeat);
      mocks.retrieve.mockResolvedValue(subscription({}, 3));
      await expect(run(dayAfter(dayAfter(SECOND_NOTICE_RUN)))).resolves.toEqual(sent);
      await expect(run(new Date(RENEWS.getTime() + 1))).resolves.toEqual(none);

      expect(mocks.sendFirstMonthRenewalEmail.mock.calls.map(([data]) => data)).toEqual([
        {
          to: "first-month@example.com",
          practiceName: "Synthetic first-month clinic",
          renewal: {
            amount: "$99.00",
            date: "January 21, 2027",
            breakdown: "1 location × $99.00 a month",
          },
          finalReminder: false,
          idempotencyKey: `lc:first-month-renewal:v1:${id}:t-7:9900`,
        },
        expect.objectContaining({
          renewal: {
            amount: "$198.00",
            date: "January 21, 2027",
            breakdown: "2 locations × $99.00 a month",
          },
          finalReminder: true,
          idempotencyKey: `lc:first-month-renewal:v1:${id}:t-3:19800`,
        }),
        expect.objectContaining({
          renewal: {
            amount: "$297.00",
            date: "January 21, 2027",
            breakdown: "3 locations × $99.00 a month",
          },
          finalReminder: true,
          idempotencyKey: `lc:first-month-renewal:v1:${id}:t-3:29700`,
        }),
      ]);
      const saved = await db
        .select({ status: communications.status, practiceId: communications.practiceId })
        .from(communications);
      expect(saved).toEqual(Array(3).fill({ status: "sent", practiceId: id }));
      expect(mocks.alertOps).not.toHaveBeenCalled();
    });

    it("never looks up a clinic that is not renewing its first month", async () => {
      await clinic("long-time", {}, new Date(STARTED.getTime() - 31 * DAY));
      await clinic("annual", { billingCadence: "year" });
      await clinic("trial", { billingStatus: "trialing" });
      await clinic("canceled", { billingStatus: "canceled", stripeSubscriptionId: null });
      await clinic("deleted", { deletedAt: STARTED });
      await clinic("held", {
        recoveryHold: true,
        recoveryHoldReason: "Synthetic hold",
        recoveryHoldSetAt: STARTED,
      });
      await clinic("later", { billingPeriodEnd: new Date(RENEWS.getTime() + DAY) });

      await expect(run(FIRST_NOTICE_RUN)).resolves.toEqual(none);
      expect(mocks.retrieve).not.toHaveBeenCalled();
    });

    it("stays quiet when Stripe says there is no regular charge to announce", async () => {
      await clinic("no-offer", { stripeBillingAccount: null });
      await clinic("ending");
      await clinic("no-email", { email: " " });
      mocks.retrieve.mockImplementation(async (id: string) =>
        id === "sub_no-offer"
          ? subscription({ metadata: {} })
          : subscription({ cancel_at_period_end: id === "sub_ending" }),
      );

      await expect(run(FIRST_NOTICE_RUN)).resolves.toEqual({
        ...none,
        candidates: 3,
        skipped: 3,
      });
      expect(mocks.retrieve).toHaveBeenCalledWith("sub_no-offer", "legacy");
      expect(mocks.sendFirstMonthRenewalEmail).not.toHaveBeenCalled();
    });

    it("does not write to a clinic that canceled while the job was running", async () => {
      const id = await clinic("just-canceled");
      mocks.retrieve.mockImplementation(async () => {
        await db
          .update(practices)
          .set({ billingStatus: "canceled", stripeSubscriptionId: null })
          .where(eq(practices.id, id));
        return subscription();
      });

      await expect(run(FIRST_NOTICE_RUN)).resolves.toEqual({
        ...none,
        candidates: 1,
        suppressed: 1,
      });
      expect(mocks.sendFirstMonthRenewalEmail).not.toHaveBeenCalled();
      await expect(db.select().from(communications)).resolves.toEqual([]);
    });

    it("tries again the next day after Stripe or email fails, and still sends the rest", async () => {
      await clinic("unreadable");
      await clinic("bounced");
      await clinic("fine");
      mocks.retrieve.mockImplementation(async (id: string) => {
        if (id === "sub_unreadable") throw new Error("Synthetic Stripe outage");
        return subscription();
      });
      mocks.sendFirstMonthRenewalEmail.mockImplementation(async (data) =>
        data.to === "bounced@example.com"
          ? { success: false, id: "", error: "Synthetic email outage" }
          : { success: true, id: "synthetic-email" },
      );
      await expect(run(FIRST_NOTICE_RUN)).resolves.toEqual({
        ...none,
        candidates: 3,
        sent: 1,
        failed: 2,
      });
      expect(mocks.alertOps).toHaveBeenCalledWith(
        "First-month renewal notices not sent",
        "Could not read 1 subscription(s) from Stripe. The next daily run tries again.",
      );

      mocks.retrieve.mockImplementation(async () => subscription());
      mocks.sendFirstMonthRenewalEmail.mockImplementation(async () => ({
        success: true,
        id: "synthetic-email",
      }));
      await expect(run(new Date(FIRST_NOTICE_RUN.getTime() + DAY))).resolves.toEqual({
        ...none,
        candidates: 3,
        sent: 2,
        deduped: 1,
      });
    });
  });

  describe("setup reminders", () => {
    it("reaches a clinic that paid at signup until it is set up or a month old", async () => {
      const created = (days: number) => ({ createdAt: new Date(Date.now() - days * DAY) });
      const stalled = await clinic("stalled", created(2));
      await clinic("today", created(0));
      await clinic("month-old", created(31));
      await clinic("past-due", { ...created(2), billingStatus: "past_due" });
      const running = await clinic("running", created(2));
      await db.insert(practiceConversionMilestones).values({
        practiceId: running,
        milestone: "activated",
        occurredAt: new Date(),
        evidenceSource: "product_records",
        evidenceKey: `client:${randomUUID()}|appointment:${randomUUID()}`,
      });
      for (const { id, email } of await db
        .select({ id: practices.id, email: practices.email })
        .from(practices)) {
        await db.insert(users).values({
          practiceId: id,
          email: `owner-${email}`,
          name: "Owner",
          role: "admin",
          passwordHash: "synthetic",
        });
      }

      const { GET } = await import("@/app/api/cron/setup-recovery/route");
      const job = async () =>
        (
          await GET(
            new Request("https://openvpm.test/api/cron/setup-recovery", {
              headers: { authorization: "Bearer synthetic-cron-secret" },
            }),
          )
        ).json();
      await expect(job()).resolves.toMatchObject({ candidates: 1, sent: 1, failed: 0 });
      expect(mocks.sendSetupRecoveryEmail.mock.calls.map(([data]) => data)).toEqual([
        expect.objectContaining({ to: "owner-stalled@example.com", attemptNumber: 1 }),
      ]);
      await expect(
        db.select({ practiceId: communications.practiceId }).from(communications),
      ).resolves.toEqual([{ practiceId: stalled }]);
      await expect(job()).resolves.toMatchObject({ candidates: 0, sent: 0 });
    });
  });
});
