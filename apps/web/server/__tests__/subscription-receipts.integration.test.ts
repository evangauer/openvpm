import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import Stripe from "stripe";
import { practices, stripeEvents } from "@openpims/db";
import { attachStripeEventPractice } from "@/lib/billing/stripe-events";
import { withSystem, withTenant } from "@/lib/tenant-db";
import { disposableClinic } from "./helpers/disposable-clinic";

const integration =
  process.env.GOLDEN_CLINIC_DB_INTEGRATION === "1" ? describe : describe.skip;
const alert = vi.fn();
const email = vi.fn();
vi.mock("@/lib/alerts", () => ({ alertOps: alert }));
vi.mock("@/lib/email-lifecycle", () => ({ sendLifecycleEmail: email }));

integration("Signed subscription receipts", () => {
  it("checks both accounts, recovers after a failed second insert and retains unlinked evidence exactly once", async () => {
    const fixture = await disposableClinic();
    const secrets = { legacy: randomUUID(), openvpm: randomUUID() };
    vi.stubEnv("STRIPE_SECRET_KEY", randomUUID());
    vi.stubEnv("STRIPE_OPENVPM_SECRET_KEY", randomUUID());
    vi.stubEnv("STRIPE_SUBSCRIPTION_WEBHOOK_SECRET", secrets.legacy);
    vi.stubEnv("STRIPE_OPENVPM_SUBSCRIPTION_WEBHOOK_SECRET", secrets.openvpm);
    vi.doMock("@openpims/db/client", () => ({ db: fixture.db }));
    try {
      // Use the real SDK's local signature verification. Stub all remote lookups.
      const { subscriptionStripe } = await import("@/lib/stripe");
      const { POST: legacy } =
        await import("../../app/api/webhooks/stripe-subscription/route");
      const { POST: openvpm } =
        await import("../../app/api/webhooks/stripe-openvpm-subscription/route");
      const { computeActivationFunnel } =
        await import("@/lib/admin/activation-funnel");
      const { reconcileConversionMilestones } =
        await import("@/lib/conversion-milestones");
      const errors = vi
        .spyOn(console, "error")
        .mockImplementation(() => undefined);

      // Nontransactional sequence advances even when the first claim rolls back.
      await fixture.owner.unsafe(`
        create sequence receipt_attempt;
        grant usage on sequence receipt_attempt to openpims_app;
        create function reject_second_receipt() returns trigger language plpgsql as $$
        begin
          if nextval('receipt_attempt') = 2 then raise exception 'synthetic-private-database-error'; end if;
          return new;
        end $$;
        create trigger fail_receipt before insert on stripe_events
          for each row execute function reject_second_receipt();
      `);
      for (const account of ["legacy", "openvpm"] as const) {
        const other = account === "legacy" ? "openvpm" : "legacy";
        const post = account === "legacy" ? legacy : openvpm;
        const subscription = "sub_synthetic_" + account;
        const customer = "cus_synthetic_" + account;
        const [foreign] = await fixture.ownerDb
          .insert(practices)
          .values({
            name: "Synthetic unrelated clinic",
            stripeBillingAccount: other,
            stripeCustomerId: customer,
            stripeSubscriptionId: subscription,
          })
          .returning();
        const retrieve = vi
          .spyOn(subscriptionStripe(account)!.subscriptions, "retrieve")
          .mockResolvedValue({
            id: subscription,
            customer,
            metadata: {},
            status: "active",
          } as Stripe.Response<Stripe.Subscription>);
        const eventId = "evt_synthetic_" + account;
        const payload = JSON.stringify({
          id: eventId,
          object: "event",
          type: "invoice.payment_succeeded",
          created: Math.floor(Date.now() / 1000),
          data: {
            object: {
              id: "in_synthetic_" + account,
              customer,
              amount_paid: 1250,
              currency: "USD",
              customer_email: "private@example.invalid",
              parent: { subscription_details: { subscription } },
            },
          },
        });
        function deliver(secret: string) {
          const signature = Stripe.webhooks.generateTestHeaderString({
            payload,
            secret,
          });
          return post(
            new Request("https://example.invalid/webhook", {
              method: "POST",
              body: payload,
              headers: { "stripe-signature": signature },
            }) as never,
          );
        }
        expect((await deliver(secrets[other])).status).toBe(400);
        expect(retrieve).not.toHaveBeenCalled();
        if (account === "legacy") {
          expect((await deliver(secrets[account])).status).toBe(500);
          expect(await fixture.ownerDb.select().from(stripeEvents)).toEqual([]);
          expect(alert).toHaveBeenCalledWith(
            "Subscription webhook evidence was not stored",
            expect.stringContaining(eventId),
          );
        }
        const response = await deliver(secrets[account]);
        expect(response.status).toBe(200);
        expect(await response.json()).toEqual({
          received: true,
          ignored: true,
        });
        const calls = retrieve.mock.calls.length;
        expect((await deliver(secrets[account])).status).toBe(200);
        expect(retrieve).toHaveBeenCalledTimes(calls);
        expect(
          await withTenant(fixture.db, foreign!.id, (tx) =>
            tx.select().from(stripeEvents),
          ),
        ).toEqual([]);
        const rows = await fixture.ownerDb.select().from(stripeEvents);
        expect(rows.filter((row) => row.eventId === eventId)).toEqual([
          expect.objectContaining({
            endpoint: "subscription",
            practiceId: null,
            evidenceKind: "positive_subscription_invoice_paid",
            amountCents: 1250,
            currency: "usd",
            objectId: "in_synthetic_" + account,
          }),
        ]);
        expect(JSON.stringify(rows)).not.toContain(customer);
      }
      const totals = await reconcileConversionMilestones(fixture.db);
      expect(totals.positivePaymentsRepaired).toBe(0);
      const funnel = await computeActivationFunnel(fixture.db, 30);
      expect(funnel.dataQuality.unmappedStripeEvidence).toBe(2);
      // Simulate a separately verified association. Only the linked event
      // may project, and running reconciliation again must do nothing.
      const [verified] = await fixture.ownerDb
        .insert(practices)
        .values({
          name: "Synthetic verified practice",
          stripeBillingAccount: "openvpm",
        })
        .returning();
      await withSystem(fixture.db, (tx) =>
        attachStripeEventPractice(tx, {
          endpoint: "subscription",
          eventId: "evt_synthetic_openvpm",
          practiceId: verified!.id,
        }),
      );
      expect(
        (await reconcileConversionMilestones(fixture.db))
          .positivePaymentsRepaired,
      ).toBe(1);
      expect(
        (await reconcileConversionMilestones(fixture.db))
          .positivePaymentsRepaired,
      ).toBe(0);
      expect(
        (await computeActivationFunnel(fixture.db, 30)).dataQuality
          .unmappedStripeEvidence,
      ).toBe(1);
      const payments = await fixture.owner`
        select practice_id, amount_cents, currency from practice_conversion_milestones
        where milestone = 'first_positive_payment'
      `;
      expect(payments).toEqual([
        { practice_id: verified!.id, amount_cents: 1250, currency: "usd" },
      ]);
      expect(email).not.toHaveBeenCalled();
      expect(
        alert.mock.calls.filter(
          ([subject]) => subject === "Unmanaged Stripe subscription event",
        ),
      ).toHaveLength(2);
      const logged = JSON.stringify([errors.mock.calls, alert.mock.calls]);
      for (const value of [
        secrets.legacy,
        secrets.openvpm,
        "private@example.invalid",
        "synthetic-private-database-error",
      ])
        expect(logged).not.toContain(value);
    } finally {
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
      vi.doUnmock("@openpims/db/client");
      await fixture.close();
    }
  }, 180_000);
});
