import { randomUUID } from "node:crypto";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { and, eq, inArray, sql } from "drizzle-orm";
const provider = vi.hoisted(() => ({
  intents: new Map<string, any>(),
  createKeys: new Map<string, string>(),
  createLost: false,
  captureLost: false,
  confirmStatus: "requires_capture",
  calls: 0,
  captures: 0,
  webhook: vi.fn(),
  refund: vi.fn(async () => ({ refundId: "re_synthetic" })),
  setupWrongCustomer: false,
}));
vi.mock("@/lib/webhook-dispatcher", () => ({ dispatchWebhookEvent: vi.fn() }));
vi.mock("@/lib/stripe", () => ({
  refundStripeCheckoutPayment: provider.refund,
  constructConnectWebhookEvent: provider.webhook,
  stripe: {
    customers: { create: vi.fn(async () => ({ id: "cus_setup" })) },
    checkout: {
      sessions: {
        create: vi.fn(async () => ({
          id: "cs_setup",
          url: "https://checkout.stripe.com/c/pay/synthetic",
        })),
        retrieve: vi.fn(async () => ({
          id: "cs_setup",
          status: "complete",
          customer: provider.setupWrongCustomer ? "cus_wrong" : "cus_setup",
          setup_intent: {
            status: "succeeded",
            customer: "cus_setup",
            payment_method: {
              id: "pm_setup",
              type: "card",
              customer: "cus_setup",
            },
          },
        })),
      },
    },
    paymentIntents: {
      create: vi.fn(async (params, options) => {
        provider.calls++;
        let id = provider.createKeys.get(options.idempotencyKey);
        if (!id) {
          id = `pi_${provider.createKeys.size + 1}`;
          provider.createKeys.set(options.idempotencyKey, id);
          provider.intents.set(id, {
            ...params,
            id,
            status: "requires_confirmation",
            amount_received: 0,
          });
        }
        if (provider.createLost) {
          provider.createLost = false;
          throw new Error("Lost create response");
        }
        return { ...provider.intents.get(id) };
      }),
      retrieve: vi.fn(async (id) => {
        provider.calls++;
        return { ...provider.intents.get(id) };
      }),
      confirm: vi.fn(async (id) => {
        provider.calls++;
        const p = provider.intents.get(id);
        p.status = provider.confirmStatus;
        p.amount_capturable = p.status === "requires_capture" ? p.amount : 0;
        if (p.status === "requires_payment_method") {
          p.payment_method = null;
          p.last_payment_error = { code: "card_declined" };
          throw Object.assign(new Error("Declined"), {
            type: "StripeCardError",
          });
        }
        return { ...p };
      }),
      capture: vi.fn(async (id) => {
        provider.calls++;
        const p = provider.intents.get(id);
        provider.captures++;
        p.status = "succeeded";
        p.amount_received = p.amount;
        if (provider.captureLost) {
          provider.captureLost = false;
          throw new Error("Lost capture response");
        }
        return { ...p };
      }),
      cancel: vi.fn(async (id) => {
        provider.calls++;
        const p = provider.intents.get(id);
        p.status = "canceled";
        return { ...p };
      }),
    },
  },
}));
import { db } from "@openpims/db/client";
import {
  practices,
  users,
  clients,
  wellnessEnrollments,
  wellnessPlans,
  practicePaymentAccounts,
  wellnessPaymentAuthorizations,
  wellnessCollections,
  invoices,
  payments,
} from "@openpims/db";
import { generateDueWellnessInvoices } from "../invoicing";
import {
  reconcileWellnessCollection,
  runWellnessCollections,
} from "../collections";
import {
  revokeWellnessSetup,
  startWellnessSetup,
  reconcileWellnessSetup,
  enrollmentTerms,
} from "../authorizations";
import { withSystem } from "@/lib/tenant-db";
import { assertNoWellnessCollection } from "../collection-guard";

const url = process.env.WELLNESS_TEST_DATABASE_URL;
// Explicit opt-in, local disposable database only. Never use ambient DATABASE_URL.
const enabled =
  !!url && ["localhost", "127.0.0.1"].includes(new URL(url).hostname);
describe.skipIf(!enabled)(
  "wellness collection real PostgreSQL / simulated Stripe",
  () => {
    beforeAll(() => {
      process.env.DATABASE_URL = url!;
      process.env.WELLNESS_AUTOPAY_ENABLED = "true";
      process.env.STRIPE_CONNECT_WEBHOOK_SECRET = "whsec_synthetic";
      process.env.NEXTAUTH_URL = "http://localhost:3197";
    });
    beforeEach(() => {
      provider.intents.clear();
      provider.createKeys.clear();
      provider.createLost = false;
      provider.captureLost = false;
      provider.confirmStatus = "requires_capture";
      provider.calls = 0;
      provider.captures = 0;
      provider.refund.mockClear();
      provider.setupWrongCustomer = false;
    });
    async function fixture(automatic = true) {
      const [practice] = await db
        .insert(practices)
        .values({ name: "Synthetic wellness clinic" })
        .returning();
      const [client] = await db
        .insert(clients)
        .values({
          practiceId: practice!.id,
          firstName: "Test",
          lastName: "Owner",
        })
        .returning();
      const [plan] = await db
        .insert(wellnessPlans)
        .values({
          practiceId: practice!.id,
          name: "Test plan",
          price: "100.00",
        })
        .returning();
      const [enrollment] = await db
        .insert(wellnessEnrollments)
        .values({
          practiceId: practice!.id,
          clientId: client!.id,
          planId: plan!.id,
          startDate: "2026-12-01",
          nextBillingDate: "2026-12-01",
        })
        .returning();
      const accountId = `acct_${randomUUID().replaceAll("-", "")}`;
      await db.insert(practicePaymentAccounts).values({
        practiceId: practice!.id,
        stripeAccountId: accountId,
        chargesEnabled: true,
        payoutsEnabled: true,
        onboardingStatus: "active",
      });
      if (automatic)
        await db.insert(wellnessPaymentAuthorizations).values({
          practiceId: practice!.id,
          clientId: client!.id,
          enrollmentId: enrollment!.id,
          accountId,
          customerId: "cus_test",
          paymentMethodId: "pm_test",
          state: "active",
          consent: "synthetic consent",
          consentedAt: new Date("2026-12-01T01:00:00Z"),
          consentAmountCents: 10800,
          currency: "usd",
          interval: "monthly",
        });
      return {
        practice: practice!,
        client: client!,
        enrollment: enrollment!,
        accountId,
      };
    }
    async function generated(f: Awaited<ReturnType<typeof fixture>>) {
      return generateDueWellnessInvoices({
        db,
        practiceId: f.practice.id,
        asOf: "2026-12-01",
      });
    }
    async function workFor(f: Awaited<ReturnType<typeof fixture>>) {
      const [work] = await db
        .select()
        .from(wellnessCollections)
        .where(eq(wellnessCollections.practiceId, f.practice.id));
      return work!;
    }
    async function step(id: string) {
      await withSystem(db, (tx) => reconcileWellnessCollection(tx, id));
    }
    async function claim(id: string) {
      await db
        .update(wellnessCollections)
        .set({ startedAt: new Date() })
        .where(eq(wellnessCollections.id, id));
    }
    it("recovers 1,000 opted-in enrollments across bounded competing workers", async () => {
      const f = await fixture();
      const extra = await db
        .insert(wellnessEnrollments)
        .values(
          Array.from({ length: 999 }, () => ({
            practiceId: f.practice.id,
            clientId: f.client.id,
            planId: f.enrollment.planId,
            startDate: "2026-12-01",
            nextBillingDate: "2026-12-01",
          })),
        )
        .returning({ id: wellnessEnrollments.id });
      await db.insert(wellnessPaymentAuthorizations).values(
        extra.map(({ id }) => ({
          practiceId: f.practice.id,
          clientId: f.client.id,
          enrollmentId: id,
          accountId: f.accountId,
          customerId: "cus_test",
          paymentMethodId: "pm_test",
          state: "active" as const,
          consent: "synthetic consent",
          consentedAt: new Date("2026-12-01T01:00:00Z"),
          consentAmountCents: 10800,
          currency: "usd",
          interval: "monthly",
        })),
      );
      for (let i = 0; i < 10; i++)
        expect((await generated(f)).generated).toBe(100);
      expect((await generated(f)).generated).toBe(0);
      expect(provider.calls).toBe(0);
      provider.createLost = true;
      provider.captureLost = true;
      let errors = 0;
      async function drain() {
        for (let i = 0; i < 60; i++) {
          const batches = await Promise.all([
            runWellnessCollections(db),
            runWellnessCollections(db),
          ]);
          for (const batch of batches) {
            expect(batch.processed).toBeLessThanOrEqual(20);
            errors += batch.errors;
          }
          if (batches.every((b) => b.processed === 0)) return;
        }
        throw new Error("Collection backlog did not drain");
      }
      await drain();
      expect(errors).toBe(2);
      // Expire both interrupted leases without sleeping or replacing their keys.
      await db
        .update(wellnessCollections)
        .set({ nextAttemptAt: new Date(0) })
        .where(
          and(
            eq(wellnessCollections.practiceId, f.practice.id),
            inArray(wellnessCollections.state, ["queued", "pending"]),
          ),
        );
      await drain();
      expect(errors).toBe(2);
      const ledger = await db
        .select({
          invoice: invoices.id,
          status: invoices.status,
          paid: invoices.paidAmount,
          amount: payments.amount,
          externalId: payments.externalId,
          state: wellnessCollections.state,
        })
        .from(invoices)
        .leftJoin(payments, eq(payments.invoiceId, invoices.id))
        .leftJoin(
          wellnessCollections,
          eq(wellnessCollections.invoiceId, invoices.id),
        )
        .where(eq(invoices.practiceId, f.practice.id));
      expect(ledger).toHaveLength(1000);
      expect(new Set(ledger.map((r) => r.invoice)).size).toBe(1000);
      expect(new Set(ledger.map((r) => r.externalId)).size).toBe(1000);
      expect(
        ledger.every(
          (r) =>
            r.status === "paid" &&
            r.paid === "108.00" &&
            r.amount === "108.00" &&
            r.state === "succeeded",
        ),
      ).toBe(true);
      expect(provider.createKeys.size).toBe(1000);
      expect(provider.captures).toBe(1000);
      const calls = provider.calls;
      expect((await runWellnessCollections(db)).processed).toBe(0);
      expect(provider.calls).toBe(calls);
    }, 180_000);
    it("starts the retry clock only when an early invoice becomes due", async () => {
      const f = await fixture();
      await db
        .update(wellnessEnrollments)
        .set({ nextBillingDate: "2099-01-01" })
        .where(eq(wellnessEnrollments.id, f.enrollment.id));
      await generateDueWellnessInvoices({
        db,
        practiceId: f.practice.id,
        asOf: "2099-01-01",
      });
      expect((await runWellnessCollections(db)).processed).toBe(1);
      expect(await workFor(f)).toMatchObject({
        state: "queued",
        startedAt: null,
      });
      expect(provider.calls).toBe(0);
      vi.useFakeTimers({ toFake: ["Date"] });
      try {
        vi.setSystemTime(new Date("2099-01-01T12:00:00Z"));
        await runWellnessCollections(db);
        await runWellnessCollections(db);
        expect((await workFor(f)).state).toBe("succeeded");
      } finally {
        vi.useRealTimers();
      }
    });
    it("blocks staff checkout, then refunds once without recharging the reopened invoice", async () => {
      const f = await fixture();
      await generated(f);
      const work = await workFor(f);
      const [admin] = await db
        .insert(users)
        .values({
          practiceId: f.practice.id,
          email: `staff-${randomUUID()}@example.invalid`,
          name: "Synthetic Staff",
          passwordHash: "synthetic-not-a-login",
          role: "admin",
        })
        .returning();
      const { billingRouter } = await import("@/server/routers/billing");
      const billing = billingRouter.createCaller({
        db,
        session: {
          expires: "2099-01-01",
          user: {
            id: admin!.id,
            practiceId: f.practice.id,
            name: admin!.name,
            email: admin!.email,
            role: admin!.role,
          },
        },
      });
      await expect(
        billing.createCardPaymentCheckout({ invoiceId: work.invoiceId }),
      ).rejects.toMatchObject({
        code: "CONFLICT",
        message: expect.stringContaining("reserved"),
      });
      await claim(work.id);
      await step(work.id);
      await step(work.id);
      const [payment] = await db
        .select()
        .from(payments)
        .where(eq(payments.invoiceId, work.invoiceId));
      const input = { paymentId: payment!.id, reason: "Synthetic refund" };
      await billing.refundPayment(input);
      await expect(billing.refundPayment(input)).rejects.toThrow(
        "already been refunded",
      );
      expect(provider.refund).toHaveBeenCalledTimes(1);
      expect(provider.refund).toHaveBeenCalledWith({
        externalId: `stripe:connect:${f.accountId}:intent:${(await workFor(f)).paymentIntentId}`,
        amountCents: 10800,
        idempotencyKey: `refund:payment:${payment!.id}`,
      });
      await step(work.id);
      expect(provider.captures).toBe(1);
      expect((await workFor(f)).state).toBe("succeeded");
      const [invoice] = await db
        .select()
        .from(invoices)
        .where(eq(invoices.id, work.invoiceId));
      expect(invoice).toMatchObject({ status: "sent", paidAmount: "0.00" });
      const rows = await db
        .select()
        .from(payments)
        .where(eq(payments.invoiceId, work.invoiceId));
      expect(rows.map((r) => r.amount).sort()).toEqual(["-108.00", "108.00"]);
    });
    it.each(["payment_method", "application_fee_amount", "id"] as const)(
      "holds a mismatch in %s through subsequent webhook deliveries",
      async (field) => {
        const f = await fixture();
        await generated(f);
        const work = await workFor(f);
        await claim(work.id);
        await step(work.id);
        const intent = provider.intents.get(
          (await workFor(f)).paymentIntentId!,
        );
        const original = intent[field];
        intent[field] = field === "application_fee_amount" ? 999 : "unexpected";
        await step(work.id);
        expect((await workFor(f)).state).toBe("review_required");
        intent[field] = original;
        const calls = provider.calls;
        await withSystem(db, (tx) =>
          reconcileWellnessCollection(tx, work.id, {
            accountId: f.accountId,
            paymentIntentId: intent.id,
          }),
        );
        expect(provider.calls).toBe(calls);
        expect(provider.captures).toBe(0);
        expect((await workFor(f)).state).toBe("review_required");
      },
    );
    it("cancels when authorization no longer matches the queued card", async () => {
      const f = await fixture();
      await generated(f);
      const work = await workFor(f);
      await claim(work.id);
      await step(work.id);
      await db
        .update(wellnessPaymentAuthorizations)
        .set({ paymentMethodId: "pm_replaced" })
        .where(eq(wellnessPaymentAuthorizations.id, work.authorizationId));
      await step(work.id);
      expect((await workFor(f)).state).toBe("cancelled");
      expect(provider.captures).toBe(0);
    });
    it("holds a declined card even if a late event presents a confirmable intent", async () => {
      const f = await fixture();
      await generated(f);
      const work = await workFor(f);
      await claim(work.id);
      await step(work.id);
      provider.confirmStatus = "requires_payment_method";
      await step(work.id);
      expect((await workFor(f)).state).toBe("failed");
      const intent = provider.intents.get((await workFor(f)).paymentIntentId!);
      intent.payment_method = work.paymentMethodId;
      intent.status = "requires_confirmation";
      provider.confirmStatus = "requires_capture";
      await step(work.id);
      expect(provider.captures).toBe(0);
      expect((await workFor(f)).state).toBe("review_required");
    });
    it("leaves opted-in enrollments manual while the feature is off", async () => {
      const f = await fixture();
      vi.stubEnv("WELLNESS_AUTOPAY_ENABLED", "false");
      try {
        expect((await generated(f)).generated).toBe(1);
        expect(await workFor(f)).toBeUndefined();
        expect(provider.calls).toBe(0);
      } finally {
        vi.unstubAllEnvs();
      }
    });
    it("only reconciles a verified event for the stored account and intent", async () => {
      const { POST } = await import("@/app/api/webhooks/stripe-connect/route");
      const f = await fixture();
      await generated(f);
      const work = await workFor(f);
      await claim(work.id);
      async function deliver(
        account: string,
        id: string,
        collectionId = work.id,
      ) {
        provider.webhook.mockResolvedValueOnce({
          type: "payment_intent.succeeded",
          account,
          data: {
            object: {
              id,
              status: "succeeded",
              metadata: { source: "wellness_collection", collectionId },
            },
          },
        });
        const res = await POST(
          new Request("https://example.invalid/api/webhooks/stripe-connect", {
            method: "POST",
            headers: { "stripe-signature": "synthetic" },
            body: "{}",
          }) as never,
        );
        expect(res.status).toBe(200);
      }
      await deliver(f.accountId, "pi_unrelated");
      expect(provider.calls).toBe(0);
      await step(work.id);
      const intent = (await workFor(f)).paymentIntentId!;
      const calls = provider.calls;
      await deliver(f.accountId, "pi_unrelated");
      await deliver("acct_other", intent);
      await deliver(f.accountId, intent, "invalid");
      expect(provider.calls).toBe(calls);
      provider.confirmStatus = "requires_action";
      await deliver(f.accountId, intent);
      expect((await workFor(f)).state).toBe("authentication_required");
      expect(provider.captures).toBe(0);
    });
    it("collects each monthly period once and leaves the next invoice manual after opt-out", async () => {
      const f = await fixture();
      vi.useFakeTimers({ toFake: ["Date"] });
      try {
        vi.setSystemTime(new Date("2027-02-02T12:00:00Z"));
        for (const asOf of ["2026-12-01", "2027-01-01"]) {
          const generate = () =>
            generateDueWellnessInvoices({
              db,
              practiceId: f.practice.id,
              asOf,
            });
          const result = await generate();
          expect(result.generated).toBe(1);
          expect((await generate()).generated).toBe(0);
          const [work] = await db
            .select()
            .from(wellnessCollections)
            .where(
              eq(wellnessCollections.invoiceId, result.invoices[0]!.invoiceId),
            );
          await claim(work!.id);
          await step(work!.id);
          await step(work!.id);
          await step(work!.id);
        }
        await withSystem(db, (tx) =>
          revokeWellnessSetup(tx, f.practice.id, f.enrollment.id, f.client.id),
        );
        const result = await generateDueWellnessInvoices({
          db,
          practiceId: f.practice.id,
          asOf: "2027-02-01",
        });
        expect(result.generated).toBe(1);
        const periods = await db
          .select({ status: invoices.status, state: wellnessCollections.state })
          .from(invoices)
          .leftJoin(
            wellnessCollections,
            eq(wellnessCollections.invoiceId, invoices.id),
          )
          .where(eq(invoices.practiceId, f.practice.id))
          .orderBy(invoices.dueDate);
        expect(periods).toEqual([
          { status: "paid", state: "succeeded" },
          { status: "paid", state: "succeeded" },
          { status: "sent", state: null },
        ]);
        expect(provider.captures).toBe(2);
        expect(provider.createKeys.size).toBe(2);
      } finally {
        vi.useRealTimers();
      }
    });
    it("holds a partial authorization before capture", async () => {
      const f = await fixture();
      await generated(f);
      const work = await workFor(f);
      await claim(work.id);
      await step(work.id);
      const intent = provider.intents.get((await workFor(f)).paymentIntentId!);
      intent.status = "requires_capture";
      intent.amount_capturable = work.amountCents - 1;
      await step(work.id);
      expect(provider.captures).toBe(0);
      expect((await workFor(f)).state).toBe("review_required");
    });
    it("reconciles a lost capture after opt-out without another charge", async () => {
      const f = await fixture();
      await generated(f);
      const work = await workFor(f);
      await claim(work.id);
      await step(work.id);
      provider.captureLost = true;
      await expect(step(work.id)).rejects.toThrow("Lost capture");
      await withSystem(db, (tx) =>
        revokeWellnessSetup(tx, f.practice.id, f.enrollment.id, f.client.id),
      );
      await step(work.id);
      expect((await workFor(f)).state).toBe("succeeded");
      expect(provider.captures).toBe(1);
      expect(
        await db
          .select()
          .from(payments)
          .where(eq(payments.invoiceId, work.invoiceId)),
      ).toHaveLength(1);
    });
    it("requires exact consent and verifies hosted setup ownership before activation", async () => {
      const f = await fixture(false);
      const terms = await enrollmentTerms(
        db,
        f.practice.id,
        f.client.id,
        f.enrollment.id,
      );
      const input = {
        practiceId: f.practice.id,
        clientId: f.client.id,
        enrollmentId: f.enrollment.id,
        consent: terms.consent,
      };
      await expect(
        withSystem(db, (tx) =>
          startWellnessSetup(tx, { ...input, consent: "stale terms" }),
        ),
      ).rejects.toThrow("terms changed");
      await withSystem(db, (tx) => startWellnessSetup(tx, input));
      const [auth] = await db
        .select()
        .from(wellnessPaymentAuthorizations)
        .where(eq(wellnessPaymentAuthorizations.enrollmentId, f.enrollment.id));
      expect(auth!.state).toBe("pending");
      await withSystem(db, (tx) =>
        reconcileWellnessSetup(tx, f.accountId, auth!.id, "cs_unrelated"),
      );
      const [pending] = await db
        .select()
        .from(wellnessPaymentAuthorizations)
        .where(eq(wellnessPaymentAuthorizations.id, auth!.id));
      expect(pending!.state).toBe("pending");
      provider.setupWrongCustomer = true;
      await withSystem(db, (tx) =>
        reconcileWellnessSetup(tx, f.accountId, auth!.id),
      );
      let [current] = await db
        .select()
        .from(wellnessPaymentAuthorizations)
        .where(eq(wellnessPaymentAuthorizations.id, auth!.id));
      expect(current!.state).toBe("pending");
      provider.setupWrongCustomer = false;
      await withSystem(db, (tx) =>
        reconcileWellnessSetup(tx, f.accountId, auth!.id),
      );
      [current] = await db
        .select()
        .from(wellnessPaymentAuthorizations)
        .where(eq(wellnessPaymentAuthorizations.id, auth!.id));
      expect(current!.state).toBe("active");
      await withSystem(db, (tx) =>
        revokeWellnessSetup(tx, f.practice.id, f.enrollment.id),
      );
      await withSystem(db, (tx) =>
        reconcileWellnessSetup(tx, f.accountId, auth!.id),
      );
      [current] = await db
        .select()
        .from(wellnessPaymentAuthorizations)
        .where(eq(wellnessPaymentAuthorizations.id, auth!.id));
      expect(current!.state).toBe("revoked");
    });
    it("defaults manual and generates only one invoice across concurrent runs", async () => {
      const f = await fixture(false);
      const results = await Promise.all([generated(f), generated(f)]);
      expect(results.reduce((n, r) => n + r.generated, 0)).toBe(1);
      expect(await workFor(f)).toBeUndefined();
    });
    it("reserves before network, survives lost create/capture responses, retries and reordering", async () => {
      const f = await fixture();
      await generated(f);
      const work = await workFor(f);
      await claim(work.id);
      await expect(
        db.insert(payments).values({
          invoiceId: work.invoiceId,
          method: "cash",
          amount: "108.00",
        }),
      ).rejects.toThrow();
      await expect(
        withSystem(db, (tx) => assertNoWellnessCollection(tx, work.invoiceId)),
      ).rejects.toThrow("reserved");
      provider.createLost = true;
      await expect(step(work.id)).rejects.toThrow("Lost create");
      expect((await workFor(f)).paymentIntentId).toBeNull();
      await step(work.id);
      expect(provider.createKeys.size).toBe(1);
      provider.captureLost = true;
      await expect(step(work.id)).rejects.toThrow("Lost capture");
      expect((await workFor(f)).state).toBe("pending");
      await expect(
        db
          .update(invoices)
          .set({ status: "void" })
          .where(eq(invoices.id, work.invoiceId)),
      ).rejects.toThrow();
      await Promise.all([step(work.id), step(work.id)]);
      const rows = await db
        .select()
        .from(payments)
        .where(eq(payments.invoiceId, work.invoiceId));
      expect(rows).toHaveLength(1);
      expect(rows[0]!.amount).toBe("108.00");
      expect((await workFor(f)).state).toBe("succeeded");
      const [invoice] = await db
        .select()
        .from(invoices)
        .where(eq(invoices.id, work.invoiceId));
      expect(invoice!.status).toBe("paid");
      await step(work.id);
      expect(provider.createKeys.size).toBe(1);
    });
    it("fails closed after create idempotency expiry without provider calls", async () => {
      const f = await fixture();
      await generated(f);
      const work = await workFor(f);
      await db
        .update(wellnessCollections)
        .set({ startedAt: new Date(Date.now() - 24 * 3600_000) })
        .where(eq(wellnessCollections.id, work.id));
      await step(work.id);
      expect((await workFor(f)).state).toBe("review_required");
      expect(provider.calls).toBe(0);
    });
    it("does not touch provider for wrong accounts, held or deleted practices", async () => {
      const f = await fixture();
      await generated(f);
      const work = await workFor(f);
      await claim(work.id);
      await withSystem(db, (tx) =>
        reconcileWellnessCollection(tx, work.id, {
          accountId: "acct_other",
          paymentIntentId: "pi_other",
        }),
      );
      await db
        .update(practices)
        .set({
          recoveryHold: true,
          recoveryHoldReason: "Synthetic recovery test",
          recoveryHoldSetAt: new Date(),
        })
        .where(eq(practices.id, f.practice.id));
      await step(work.id);
      await db
        .update(practices)
        .set({ recoveryHold: false, deletedAt: new Date() })
        .where(eq(practices.id, f.practice.id));
      await step(work.id);
      expect(provider.calls).toBe(0);
    });
    it("opt-out cancels an already-created intent without capture", async () => {
      const f = await fixture();
      await generated(f);
      const work = await workFor(f);
      await claim(work.id);
      await step(work.id);
      await withSystem(db, (tx) =>
        revokeWellnessSetup(tx, f.practice.id, f.enrollment.id, f.client.id),
      );
      await step(work.id);
      expect((await workFor(f)).state).toBe("cancelled");
      await db.insert(payments).values({
        invoiceId: work.invoiceId,
        method: "cash",
        amount: "108.00",
      });
      expect([...provider.intents.values()][0].amount_received).toBe(0);
    });
    it("authentication-required holds the invoice until cancellation is verified", async () => {
      const f = await fixture();
      await generated(f);
      const work = await workFor(f);
      await claim(work.id);
      await step(work.id);
      provider.confirmStatus = "requires_action";
      await step(work.id);
      expect((await workFor(f)).state).toBe("authentication_required");
      await expect(
        db.insert(payments).values({
          invoiceId: work.invoiceId,
          method: "cash",
          amount: "108.00",
        }),
      ).rejects.toThrow();
      await db
        .update(wellnessCollections)
        .set({ state: "cancel_requested" })
        .where(eq(wellnessCollections.id, work.id));
      await step(work.id);
      expect((await workFor(f)).state).toBe("cancelled");
    });
    it("enforces tenant identity in database constraints and RLS", async () => {
      const a = await fixture();
      const b = await fixture(false);
      await generated(a);
      await expect(
        db.insert(wellnessPaymentAuthorizations).values({
          practiceId: a.practice.id,
          clientId: b.client.id,
          enrollmentId: a.enrollment.id,
          accountId: a.accountId,
          consent: "invalid",
          consentAmountCents: 10800,
          currency: "usd",
          interval: "monthly",
        }),
      ).rejects.toThrow();
      await db.transaction(async (tx) => {
        await tx.execute(sql`set local role openpims_app`);
        await tx.execute(
          sql`select set_config('app.current_practice_id', ${b.practice.id}, true)`,
        );
        expect(
          await tx
            .select()
            .from(wellnessCollections)
            .where(eq(wellnessCollections.practiceId, a.practice.id)),
        ).toHaveLength(0);
        expect(
          await tx
            .select()
            .from(wellnessPaymentAuthorizations)
            .where(eq(wellnessPaymentAuthorizations.practiceId, a.practice.id)),
        ).toHaveLength(0);
      });
    });
    it("does not collect overdue periods from before consent", async () => {
      const f = await fixture();
      await db
        .update(wellnessPaymentAuthorizations)
        .set({ consentedAt: new Date("2026-12-05T12:00:00Z") })
        .where(eq(wellnessPaymentAuthorizations.enrollmentId, f.enrollment.id));
      expect((await generated(f)).generated).toBe(1);
      expect(await workFor(f)).toBeUndefined();
      expect(provider.calls).toBe(0);
    });
    it("expires consent when invoice terms change and leaves the invoice manual", async () => {
      const f = await fixture();
      await db
        .update(wellnessPlans)
        .set({ price: "101.00" })
        .where(eq(wellnessPlans.id, f.enrollment.planId));
      expect((await generated(f)).generated).toBe(1);
      expect(await workFor(f)).toBeUndefined();
      const [auth] = await db
        .select()
        .from(wellnessPaymentAuthorizations)
        .where(eq(wellnessPaymentAuthorizations.enrollmentId, f.enrollment.id));
      expect(auth!.state).toBe("revoked");
    });
    it("bounds invoice scheduling for 1,000 enrollments without provider calls", async () => {
      const f = await fixture(false);
      await db.insert(wellnessEnrollments).values(
        Array.from({ length: 999 }, () => ({
          practiceId: f.practice.id,
          clientId: f.client.id,
          planId: f.enrollment.planId,
          startDate: "2026-12-01",
          nextBillingDate: "2026-12-01",
        })),
      );
      let count = 0;
      for (let i = 0; i < 10; i++) {
        const result = await generated(f);
        expect(result.generated).toBeLessThanOrEqual(100);
        count += result.generated;
      }
      expect(count).toBe(1000);
      expect((await generated(f)).generated).toBe(0);
      expect(provider.calls).toBe(0);
    }, 60_000);
  },
);
