import { afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { PgDialect } from "drizzle-orm/pg-core";

const mocks = vi.hoisted(() => {
  const selectResults: unknown[][] = [];
  const updateReturns: unknown[][] = [];

  const select = vi.fn(() => {
    const result = selectResults.shift() ?? [];
    const builder = {
      from: vi.fn(() => builder),
      where: vi.fn(() => builder),
      limit: vi.fn(async () => result),
      then: (
        resolve: (value: unknown[]) => unknown,
        reject?: (error: unknown) => unknown,
      ) => Promise.resolve(result).then(resolve, reject),
    };
    return builder;
  });

  const updateReturning = vi.fn(async () => updateReturns.shift() ?? []);
  const updateWhere = vi.fn((_condition: unknown) => ({
    returning: updateReturning,
  }));
  const updateSet = vi.fn((_values: unknown) => ({ where: updateWhere }));
  const update = vi.fn(() => ({ set: updateSet }));

  const db = { select, update };

  return {
    db,
    select,
    selectResults,
    updateReturns,
    updateSet,
    updateWhere,
    retrieveOpenvpmSubscription: vi.fn(),
    constructSubscriptionWebhookEvent: vi.fn(),
    retrieveSubscription: vi.fn(),
    retrieveInvoice: vi.fn(),
    claimStripeEvent: vi.fn(async () => true),
    attachStripeEventPractice: vi.fn(async () => undefined),
    projectStripeConversionMilestonesForEvent: vi.fn(async () => 1),
    syncPracticeSubscriptionQuantities: vi.fn(async () => ({ status: "ok" })),
    alertOps: vi.fn(async () => undefined),
    sendLifecycleEmail: vi.fn(
      async (_opts: { send: () => Promise<unknown> }) => undefined,
    ),
    sendPaymentReceiptEmail: vi.fn(async () => undefined),
    sendPaymentFailedEmail: vi.fn(async () => undefined),
    withSystem: vi.fn(async (_db: unknown, fn: (tx: unknown) => unknown) =>
      fn(db),
    ),
  };
});

vi.mock("@openpims/db/client", () => ({
  db: mocks.db,
}));

vi.mock("@/lib/tenant-db", () => ({
  withSystem: mocks.withSystem,
}));

vi.mock("@/lib/stripe", () => ({
  constructSubscriptionWebhookEvent: mocks.constructSubscriptionWebhookEvent,
  subscriptionStripe: vi.fn(() => ({ subscriptions: { retrieve: mocks.retrieveOpenvpmSubscription } })),
  stripe: {
    subscriptions: {
      retrieve: mocks.retrieveSubscription,
    },
    invoices: {
      retrieve: mocks.retrieveInvoice,
    },
  },
}));

vi.mock("@/lib/billing/stripe-events", () => ({
  claimStripeEvent: mocks.claimStripeEvent,
  attachStripeEventPractice: mocks.attachStripeEventPractice,
}));

vi.mock("@/lib/billing/subscription-sync", () => ({
  syncPracticeSubscriptionQuantities: mocks.syncPracticeSubscriptionQuantities,
}));

vi.mock("@/lib/alerts", () => ({
  alertOps: mocks.alertOps,
}));

vi.mock("@/lib/email", () => ({
  sendPaymentReceiptEmail: mocks.sendPaymentReceiptEmail,
  sendPaymentFailedEmail: mocks.sendPaymentFailedEmail,
}));

vi.mock("@/lib/email-lifecycle", () => ({
  sendLifecycleEmail: mocks.sendLifecycleEmail,
}));

vi.mock("@/lib/conversion-milestones", () => ({
  projectStripeConversionMilestonesForEvent:
    mocks.projectStripeConversionMilestonesForEvent,
}));

const { POST } = await import("./route");
const { POST: OPENVPM_POST } = await import("../stripe-openvpm-subscription/route");
const { STRIPE_WEBHOOK_BODY_MAX_BYTES } =
  await import("@/lib/stripe-webhook-limits");

const ROUTE_SOURCE = readFileSync(
  new URL("../../../../lib/billing/subscription-webhook.ts", import.meta.url),
  "utf8",
);
const PRACTICE_ID = "00000000-0000-0000-0000-0000000000aa";
const CUSTOMER_ID = "cus_test_123";
const SUBSCRIPTION_ID = "sub_test_123";
const PRICE_ID = "price_cloud_location";
const EVENT_CREATED = Math.floor(Date.parse("2026-08-02T03:04:05.000Z") / 1000);

function stripeRequest() {
  return new Request("https://openvpm.test/api/webhooks/stripe-subscription", {
    method: "POST",
    headers: { "stripe-signature": "sig" },
    body: "{}",
  }) as never;
}

function oversizedStripeRequest() {
  return new Request("https://openvpm.test/api/webhooks/stripe-subscription", {
    method: "POST",
    headers: {
      "stripe-signature": "sig",
      "content-length": String(STRIPE_WEBHOOK_BODY_MAX_BYTES + 1),
    },
    body: "{}",
  }) as never;
}

function streamedOversizedStripeRequest() {
  return new Request("https://openvpm.test/api/webhooks/stripe-subscription", {
    method: "POST",
    headers: { "stripe-signature": "sig" },
    body: "x".repeat(STRIPE_WEBHOOK_BODY_MAX_BYTES + 1),
  }) as never;
}

function checkoutCompletedEvent() {
  return {
    id: "evt_checkout",
    type: "checkout.session.completed",
    created: EVENT_CREATED,
    data: {
      object: {
        id: "cs_subscription",
        mode: "subscription",
        payment_method_collection: "always",
        client_reference_id: PRACTICE_ID,
        customer: CUSTOMER_ID,
        subscription: SUBSCRIPTION_ID,
      },
    },
  };
}

function stripeSubscription(
  status: "trialing" | "active" | "past_due" | "unpaid" | "canceled" = "active",
  metadata: Record<string, string> = { practiceId: PRACTICE_ID },
) {
  return {
    id: SUBSCRIPTION_ID,
    customer: CUSTOMER_ID,
    metadata,
    status,
    trial_end: status === "trialing" ? 1782604800 : null,
    items: {
      data: [{ price: { id: PRICE_ID } }],
    },
  };
}

function subscriptionUpdatedEvent(
  status: "trialing" | "active" = "active",
  eventId = "evt_subscription",
) {
  return {
    id: eventId,
    type: "customer.subscription.updated",
    created: EVENT_CREATED,
    data: {
      object: stripeSubscription(status),
    },
  };
}

function invoicePaymentSucceededEvent(subscriptionId?: string) {
  return {
    id: "evt_invoice_paid",
    type: "invoice.payment_succeeded",
    created: EVENT_CREATED,
    data: {
      object: {
        id: "in_paid",
        customer: CUSTOMER_ID,
        amount_paid: 7900,
        currency: "usd",
        period_start: Math.floor(Date.parse("2026-07-01T02:00:00.000Z") / 1000),
        period_end: Math.floor(Date.parse("2026-08-01T02:00:00.000Z") / 1000),
        hosted_invoice_url: "https://billing.stripe.test/in_paid",
        parent: subscriptionId
          ? {
              type: "subscription_details",
              quote_details: null,
              subscription_details: {
                metadata: { practiceId: PRACTICE_ID },
                subscription: subscriptionId,
              },
            }
          : null,
      },
    },
  };
}

function invoicePaymentFailedEvent() {
  return {
    id: "evt_invoice_failed",
    type: "invoice.payment_failed",
    data: {
      object: {
        id: "in_failed",
        customer: CUSTOMER_ID,
        amount_due: 7900,
        currency: "usd",
        attempt_count: 2,
        next_payment_attempt: Math.floor(
          Date.parse("2026-07-01T02:00:00.000Z") / 1000,
        ),
        parent: {
          type: "subscription_details",
          quote_details: null,
          subscription_details: {
            metadata: { practiceId: PRACTICE_ID },
            subscription: SUBSCRIPTION_ID,
          },
        },
      },
    },
  };
}

function invokeLifecycleSendOnce() {
  mocks.sendLifecycleEmail.mockImplementationOnce(
    async (opts: {
      stillEligible?: (tx: unknown) => Promise<boolean>;
      send: () => Promise<unknown>;
    }) => {
      if (opts.stillEligible && !(await opts.stillEligible(mocks.db))) return;
      await opts.send();
    },
  );
}

afterEach(() => {
  vi.clearAllMocks();
  mocks.selectResults.length = 0;
  mocks.updateReturns.length = 0;
  mocks.claimStripeEvent.mockResolvedValue(true);
  mocks.attachStripeEventPractice.mockResolvedValue(undefined);
  mocks.projectStripeConversionMilestonesForEvent.mockResolvedValue(1);
  mocks.retrieveSubscription.mockResolvedValue(stripeSubscription());
  delete process.env.STRIPE_PRICE_CLOUD_LOCATION;
});

describe("Stripe subscription webhook", () => {
  it("rejects oversized payloads before Stripe verification or DB work", async () => {
    const response = await POST(oversizedStripeRequest());

    expect(response.status).toBe(413);
    await expect(response.json()).resolves.toEqual({
      error: "Stripe webhook payload too large",
    });
    expect(mocks.constructSubscriptionWebhookEvent).not.toHaveBeenCalled();
    expect(mocks.withSystem).not.toHaveBeenCalled();
    expect(mocks.updateSet).not.toHaveBeenCalled();
  });

  it("rejects streamed oversized payloads without a content-length header", async () => {
    const response = await POST(streamedOversizedStripeRequest());

    expect(response.status).toBe(413);
    await expect(response.json()).resolves.toEqual({
      error: "Stripe webhook payload too large",
    });
    expect(mocks.constructSubscriptionWebhookEvent).not.toHaveBeenCalled();
    expect(mocks.withSystem).not.toHaveBeenCalled();
  });

  it("uses the capped streaming body reader", () => {
    expect(ROUTE_SOURCE).toContain("readRequestTextWithLimit(");
    expect(ROUTE_SOURCE).toContain("STRIPE_WEBHOOK_BODY_MAX_BYTES");
    expect(ROUTE_SOURCE).not.toMatch(/\b(?:req|request)\.text\(\)/);
  });

  it("claims and applies Checkout subscription state after linking an active practice", async () => {
    process.env.STRIPE_PRICE_CLOUD_LOCATION = PRICE_ID;
    mocks.constructSubscriptionWebhookEvent.mockResolvedValue(
      checkoutCompletedEvent(),
    );
    mocks.retrieveSubscription.mockResolvedValueOnce(
      stripeSubscription("trialing"),
    );
    mocks.updateReturns.push([{ id: PRACTICE_ID }], [{ id: PRACTICE_ID }]);

    const response = await POST(stripeRequest());

    await expect(response.json()).resolves.toEqual({ received: true });
    expect(mocks.claimStripeEvent).toHaveBeenCalledWith(mocks.db, {
      eventId: "evt_checkout",
      endpoint: "subscription",
      eventType: "checkout.session.completed",
      evidence: {
        eventCreatedAt: new Date(EVENT_CREATED * 1000),
        objectId: "cs_subscription",
        evidenceKind: "subscription_checkout_completed",
      },
    });
    expect(mocks.attachStripeEventPractice).toHaveBeenCalledWith(mocks.db, {
      eventId: "evt_checkout",
      endpoint: "subscription",
      practiceId: PRACTICE_ID,
    });
    expect(mocks.updateSet).toHaveBeenCalledWith({
      stripeCustomerId: CUSTOMER_ID,
      stripeSubscriptionId: SUBSCRIPTION_ID,
    });
    expect(mocks.retrieveSubscription).toHaveBeenCalledWith(SUBSCRIPTION_ID);
    expect(mocks.updateSet).toHaveBeenCalledWith(
      expect.objectContaining({
        subscriptionTier: "cloud",
        billingStatus: "trialing",
        stripeCustomerId: CUSTOMER_ID,
        stripeSubscriptionId: SUBSCRIPTION_ID,
      }),
    );
    expect(mocks.syncPracticeSubscriptionQuantities).toHaveBeenCalledWith({
      db: mocks.db,
      practiceId: PRACTICE_ID,
      subscriptionId: SUBSCRIPTION_ID,
    });
    expect(
      mocks.projectStripeConversionMilestonesForEvent,
    ).toHaveBeenCalledWith(mocks.db, "evt_checkout");
  });

  it("does not sync Checkout quantities when no active practice was updated", async () => {
    mocks.constructSubscriptionWebhookEvent.mockResolvedValue(
      checkoutCompletedEvent(),
    );
    mocks.updateReturns.push([]);

    const response = await POST(stripeRequest());

    await expect(response.json()).resolves.toEqual({ received: true });
    expect(mocks.retrieveSubscription).not.toHaveBeenCalled();
    expect(mocks.syncPracticeSubscriptionQuantities).not.toHaveBeenCalled();
  });

  it("applies subscription updates only after touching an active practice", async () => {
    process.env.STRIPE_PRICE_CLOUD_LOCATION = PRICE_ID;
    mocks.constructSubscriptionWebhookEvent.mockResolvedValue(
      subscriptionUpdatedEvent(),
    );
    mocks.updateReturns.push([{ id: PRACTICE_ID }]);

    const response = await POST(stripeRequest());

    await expect(response.json()).resolves.toEqual({ received: true });
    expect(mocks.updateSet).toHaveBeenCalledWith(
      expect.objectContaining({
        subscriptionTier: "cloud",
        billingStatus: "active",
        stripeCustomerId: CUSTOMER_ID,
        stripeSubscriptionId: SUBSCRIPTION_ID,
        trialEndsAt: null,
      }),
    );
    expect(mocks.syncPracticeSubscriptionQuantities).toHaveBeenCalledWith({
      db: mocks.db,
      practiceId: PRACTICE_ID,
      subscriptionId: SUBSCRIPTION_ID,
    });
    expect(mocks.claimStripeEvent).toHaveBeenCalledWith(mocks.db, {
      eventId: "evt_subscription",
      endpoint: "subscription",
      eventType: "customer.subscription.updated",
    });
    expect(
      mocks.projectStripeConversionMilestonesForEvent,
    ).not.toHaveBeenCalled();
  });

  it("stores the subscription's billing period, usage period and billed locations", async () => {
    process.env.STRIPE_PRICE_CLOUD_LOCATION = PRICE_ID;
    const periodStart = Math.floor(Date.parse("2026-11-03T15:00:00.000Z") / 1000);
    const periodEnd = Math.floor(Date.parse("2026-12-03T15:00:00.000Z") / 1000);
    mocks.retrieveSubscription.mockResolvedValueOnce({
      ...stripeSubscription(),
      items: {
        data: [
          {
            id: "si_location",
            quantity: 2,
            price: { id: PRICE_ID, recurring: { interval: "month" } },
            current_period_start: periodStart,
            current_period_end: periodEnd,
          },
        ],
      },
    });
    mocks.constructSubscriptionWebhookEvent.mockResolvedValue(
      subscriptionUpdatedEvent(),
    );
    mocks.updateReturns.push([{ id: PRACTICE_ID }]);

    await POST(stripeRequest());

    // Allowances reset with Stripe's period and scale with billed locations.
    expect(mocks.updateSet).toHaveBeenCalledWith(
      expect.objectContaining({
        billingCadence: "month",
        billingPeriodStart: new Date(periodStart * 1000),
        billingPeriodEnd: new Date(periodEnd * 1000),
        usagePeriodStart: new Date(periodStart * 1000),
        usagePeriodEnd: new Date(periodEnd * 1000),
        billedLocationQuantity: 2,
      }),
    );
  });

  it("does not manufacture payment evidence from a zero-dollar invoice", async () => {
    const event = invoicePaymentSucceededEvent(SUBSCRIPTION_ID);
    event.data.object.amount_paid = 0;
    mocks.constructSubscriptionWebhookEvent.mockResolvedValue(event);

    const response = await POST(stripeRequest());

    await expect(response.json()).resolves.toEqual({ received: true });
    expect(mocks.claimStripeEvent).toHaveBeenCalledWith(mocks.db, {
      eventId: "evt_invoice_paid",
      endpoint: "subscription",
      eventType: "invoice.payment_succeeded",
    });
    expect(mocks.attachStripeEventPractice).not.toHaveBeenCalled();
    expect(
      mocks.projectStripeConversionMilestonesForEvent,
    ).not.toHaveBeenCalled();
    expect(mocks.retrieveSubscription).not.toHaveBeenCalled();
  });

  it("does not customer-fallback a subscription invoice when its strict practice mapping is inactive", async () => {
    mocks.constructSubscriptionWebhookEvent.mockResolvedValue(
      invoicePaymentSucceededEvent(SUBSCRIPTION_ID),
    );
    mocks.retrieveSubscription.mockResolvedValueOnce(stripeSubscription());
    // applySubscription resolved the signed metadata id, but that practice is
    // missing/deleted and therefore cannot be updated.
    mocks.updateReturns.push([]);

    const response = await POST(stripeRequest());

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ received: true });
    expect(mocks.retrieveSubscription).toHaveBeenCalledWith(SUBSCRIPTION_ID);
    expect(mocks.select).not.toHaveBeenCalled();
    expect(mocks.attachStripeEventPractice).not.toHaveBeenCalled();
    expect(mocks.sendLifecycleEmail).not.toHaveBeenCalled();
    expect(
      mocks.projectStripeConversionMilestonesForEvent,
    ).toHaveBeenCalledWith(mocks.db, "evt_invoice_paid");
    // Someone paid and has nothing to show for it, so a person has to look.
    expect(mocks.alertOps).toHaveBeenCalledExactlyOnceWith(
      "Subscription payment matches no clinic",
      `invoice=in_paid subscription=${SUBSCRIPTION_ID} practice=${PRACTICE_ID} account=legacy`,
    );
  });

  it("keeps successful billing committed when milestone projection needs repair", async () => {
    mocks.constructSubscriptionWebhookEvent.mockResolvedValue(
      checkoutCompletedEvent(),
    );
    mocks.updateReturns.push([{ id: PRACTICE_ID }], [{ id: PRACTICE_ID }]);
    mocks.projectStripeConversionMilestonesForEvent.mockRejectedValueOnce(
      new Error("projection unavailable"),
    );

    const response = await POST(stripeRequest());

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ received: true });
    expect(mocks.syncPracticeSubscriptionQuantities).toHaveBeenCalledOnce();
    expect(mocks.alertOps).toHaveBeenCalledWith(
      "Subscription conversion projection failed",
      expect.stringContaining("retried from local evidence"),
    );
  });

  it.each(["checkout-first", "subscription-first"] as const)(
    "converges on current Stripe state when events arrive %s",
    async (order) => {
      process.env.STRIPE_PRICE_CLOUD_LOCATION = PRICE_ID;
      const checkout = checkoutCompletedEvent();
      const updated = subscriptionUpdatedEvent(
        "active",
        "evt_subscription_active",
      );
      const events =
        order === "checkout-first" ? [checkout, updated] : [updated, checkout];
      mocks.constructSubscriptionWebhookEvent
        .mockResolvedValueOnce(events[0])
        .mockResolvedValueOnce(events[1]);
      mocks.retrieveSubscription.mockResolvedValueOnce(
        stripeSubscription("active"),
      );
      mocks.updateReturns.push(
        [{ id: PRACTICE_ID }],
        [{ id: PRACTICE_ID }],
        [{ id: PRACTICE_ID }],
      );

      await expect(
        POST(stripeRequest()).then((r) => r.json()),
      ).resolves.toEqual({
        received: true,
      });
      await expect(
        POST(stripeRequest()).then((r) => r.json()),
      ).resolves.toEqual({
        received: true,
      });

      const statusWrites = mocks.updateSet.mock.calls
        .map(([values]) => values as Record<string, unknown>)
        .filter((values) => "billingStatus" in values);
      expect(statusWrites).toHaveLength(2);
      expect(statusWrites.at(-1)).toEqual(
        expect.objectContaining({
          billingStatus: "active",
          stripeSubscriptionId: SUBSCRIPTION_ID,
        }),
      );
    },
  );

  it("does no reconciliation work for a duplicate claimed event", async () => {
    mocks.constructSubscriptionWebhookEvent.mockResolvedValue(
      checkoutCompletedEvent(),
    );
    mocks.claimStripeEvent.mockResolvedValueOnce(false);

    const response = await POST(stripeRequest());

    await expect(response.json()).resolves.toEqual({ received: true });
    expect(mocks.updateSet).not.toHaveBeenCalled();
    expect(mocks.retrieveSubscription).not.toHaveBeenCalled();
    expect(mocks.syncPracticeSubscriptionQuantities).not.toHaveBeenCalled();
  });

  it("falls back to an unambiguous stored subscription when metadata is absent", async () => {
    process.env.STRIPE_PRICE_CLOUD_LOCATION = PRICE_ID;
    const event = subscriptionUpdatedEvent();
    event.data.object.metadata = {};
    mocks.constructSubscriptionWebhookEvent.mockResolvedValue(event);
    mocks.selectResults.push([
      { id: PRACTICE_ID, stripeSubscriptionId: SUBSCRIPTION_ID },
    ]);
    mocks.updateReturns.push([{ id: PRACTICE_ID }]);

    const response = await POST(stripeRequest());

    await expect(response.json()).resolves.toEqual({ received: true });
    expect(mocks.updateSet).toHaveBeenCalledWith(
      expect.objectContaining({
        billingStatus: "active",
        stripeSubscriptionId: SUBSCRIPTION_ID,
      }),
    );
  });

  it("acknowledges unrelated Stripe account subscriptions without retry noise", async () => {
    const event = subscriptionUpdatedEvent();
    event.data.object.metadata = {};
    mocks.constructSubscriptionWebhookEvent.mockResolvedValue(event);
    mocks.retrieveSubscription.mockResolvedValueOnce(
      stripeSubscription("active", {}),
    );
    mocks.selectResults.push([]);

    const response = await POST(stripeRequest());

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      received: true,
      ignored: true,
    });
    expect(mocks.updateSet).not.toHaveBeenCalled();
    expect(mocks.claimStripeEvent).toHaveBeenLastCalledWith(mocks.db, {
      eventId: "evt_subscription",
      endpoint: "subscription",
      eventType: "customer.subscription.updated",
    });
    expect(mocks.withSystem).toHaveBeenCalledTimes(2);
    expect(mocks.alertOps).toHaveBeenCalledWith(
      "Unmanaged Stripe subscription event",
      "type=customer.subscription.updated id=evt_subscription account=legacy",
    );
  });

  it("avoids a second alert when concurrent delivery wins the receipt claim", async () => {
    mocks.constructSubscriptionWebhookEvent.mockResolvedValue(invoicePaymentSucceededEvent(SUBSCRIPTION_ID));
    mocks.retrieveOpenvpmSubscription.mockResolvedValueOnce(stripeSubscription("active", {}));
    mocks.selectResults.push([]);
    mocks.claimStripeEvent.mockResolvedValueOnce(true).mockResolvedValueOnce(false);

    expect((await OPENVPM_POST(stripeRequest())).status).toBe(200);
    expect(mocks.claimStripeEvent).toHaveBeenCalledTimes(2);
    expect(mocks.alertOps).not.toHaveBeenCalled();
    expect(mocks.updateSet).not.toHaveBeenCalled();
    expect(mocks.projectStripeConversionMilestonesForEvent).not.toHaveBeenCalled();
  });

  it("logs the legacy endpoint when signature verification fails without leaking secrets", async () => {
    const secret = "synthetic-private-verifier-value";
    const signature = "t=1710000000,v1=legacy_signature_material";
    mocks.constructSubscriptionWebhookEvent.mockRejectedValueOnce(
      new Error(`No signatures found matching ${secret} header ${signature}`),
    );
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);

    const response = await POST(
      new Request("https://openvpm.test/api/webhooks/stripe-subscription", {
        method: "POST",
        headers: { "stripe-signature": signature },
        body: "{}",
      }) as never,
    );

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ error: "Invalid signature" });
    expect(mocks.withSystem).not.toHaveBeenCalled();
    const logged = JSON.stringify(errorSpy.mock.calls);
    expect(logged).toContain(
      "endpoint=/api/webhooks/stripe-subscription account=legacy",
    );
    expect(logged).not.toContain(secret);
    expect(logged).not.toContain(signature);
    expect(logged).not.toContain("whsec_");
    errorSpy.mockRestore();
  });

  it("alerts and retries when metadata-free mapping is ambiguous", async () => {
    const event = subscriptionUpdatedEvent();
    event.data.object.metadata = {};
    mocks.constructSubscriptionWebhookEvent.mockResolvedValue(event);
    mocks.retrieveSubscription.mockResolvedValueOnce(
      stripeSubscription("active", {}),
    );
    mocks.selectResults.push([
      { id: PRACTICE_ID, stripeSubscriptionId: SUBSCRIPTION_ID },
      {
        id: "00000000-0000-0000-0000-0000000000bb",
        stripeSubscriptionId: SUBSCRIPTION_ID,
      },
    ]);

    const response = await POST(stripeRequest());

    expect(response.status).toBe(500);
    await expect(response.json()).resolves.toEqual({ error: "Handler error" });
    expect(mocks.updateSet).not.toHaveBeenCalled();
    expect(mocks.alertOps).toHaveBeenCalledWith(
      "Subscription webhook handler error",
      expect.stringContaining("could not be mapped unambiguously"),
    );
  });

  it("normalizes subscription receipt billing contacts before claiming and sending", async () => {
    mocks.constructSubscriptionWebhookEvent.mockResolvedValue(
      invoicePaymentSucceededEvent(),
    );
    mocks.selectResults.push([
      {
        id: PRACTICE_ID,
        email: " Owner@Example.COM ",
        name: "Westside Vet",
        timezone: "America/Los_Angeles",
      },
    ]);
    invokeLifecycleSendOnce();

    const response = await POST(stripeRequest());

    await expect(response.json()).resolves.toEqual({ received: true });
    expect(mocks.sendLifecycleEmail).toHaveBeenCalledWith(
      expect.objectContaining({
        practiceId: PRACTICE_ID,
        to: "owner@example.com",
        emailType: "receipt",
        dedupeKey: "lc:receipt:in_paid",
      }),
    );
    expect(mocks.sendPaymentReceiptEmail).toHaveBeenCalledWith({
      to: "owner@example.com",
      practiceName: "Westside Vet",
      amount: "$79.00",
      periodLabel: "June 30, 2026 – July 31, 2026",
      invoiceUrl: "https://billing.stripe.test/in_paid",
      idempotencyKey: "lc:receipt:in_paid",
    });
  });

  describe("receipt dates and next charge", () => {
    const seconds = (iso: string) => Date.parse(iso) / 1000;
    const started = seconds("2026-12-21T18:00:00Z");
    const renews = seconds("2027-01-21T18:00:00Z");

    /** Two locations on the monthly plan, `periodStart` into the subscription. */
    function monthlySubscription(periodStart: number, periodEnd: number) {
      return {
        ...stripeSubscription("active", {
          practiceId: PRACTICE_ID,
          offer: "first_month",
        }),
        start_date: started,
        cancel_at: null,
        cancel_at_period_end: false,
        items: {
          data: [
            {
              id: "si_location",
              quantity: 2,
              current_period_start: periodStart,
              current_period_end: periodEnd,
              price: { id: PRICE_ID, unit_amount: 9900, currency: "usd" },
            },
          ],
        },
      };
    }

    function line(
      price: string,
      start: number,
      end: number,
      proration = false,
    ) {
      return {
        period: { start, end },
        pricing: { type: "price_details", price_details: { price } },
        parent: { subscription_item_details: { proration } },
      };
    }

    async function receiptFor(
      subscription: ReturnType<typeof monthlySubscription>,
      lines: ReturnType<typeof line>[],
    ) {
      process.env.STRIPE_PRICE_CLOUD_LOCATION = PRICE_ID;
      const event = invoicePaymentSucceededEvent(SUBSCRIPTION_ID);
      Object.assign(event.data.object, { lines: { data: lines } });
      mocks.constructSubscriptionWebhookEvent.mockResolvedValue(event);
      mocks.retrieveSubscription.mockResolvedValueOnce(subscription);
      mocks.updateReturns.push([{ id: PRACTICE_ID }]);
      mocks.selectResults.push([
        {
          id: PRACTICE_ID,
          email: "owner@example.com",
          name: "Westside Vet",
          timezone: "America/New_York",
        },
      ]);
      invokeLifecycleSendOnce();
      expect((await POST(stripeRequest())).status).toBe(200);
      expect(mocks.sendPaymentReceiptEmail).toHaveBeenCalledOnce();
      const [receipt] = mocks.sendPaymentReceiptEmail.mock
        .calls[0] as unknown as [Record<string, unknown>];
      return receipt;
    }

    it("tells a clinic in its first month what comes next", async () => {
      const receipt = await receiptFor(monthlySubscription(started, renews), [
        line("price_ai_overage", started, started),
        line(PRICE_ID, started, renews),
      ]);
      expect(receipt).toMatchObject({
        // The invoice's own period is a different month.
        periodLabel: "December 21, 2026 – January 21, 2027",
        nextCharge: {
          amount: "$198.00",
          date: "January 21, 2027",
          breakdown: "2 locations × $99.00 a month",
        },
      });
    });

    it("leaves the next charge off once the regular price has started", async () => {
      const secondEnd = seconds("2027-02-21T18:00:00Z");
      const receipt = await receiptFor(monthlySubscription(renews, secondEnd), [
        // A mid-month change bills its own dates ahead of the plan.
        line(PRICE_ID, seconds("2027-01-10T18:00:00Z"), renews, true),
        line(PRICE_ID, renews, secondEnd),
      ]);
      expect(receipt).toMatchObject({
        periodLabel: "January 21, 2027 – February 21, 2027",
      });
      expect(receipt).not.toHaveProperty("nextCharge");
    });

    it("uses the dates of the extra usage when that is all an invoice has", async () => {
      const receipt = await receiptFor(
        monthlySubscription(renews, seconds("2027-02-21T18:00:00Z")),
        [line("price_ai_overage", started, renews)],
      );
      expect(receipt).toMatchObject({
        periodLabel: "December 21, 2026 – January 21, 2027",
      });
    });
  });

  it("does not call the email provider until the billing transaction commits", async () => {
    mocks.constructSubscriptionWebhookEvent.mockResolvedValue(
      invoicePaymentSucceededEvent(),
    );
    mocks.selectResults.push([
      {
        id: PRACTICE_ID,
        email: "owner@example.com",
        name: "Westside Vet",
        timezone: "UTC",
      },
    ]);
    let transactionOpen = false;
    mocks.withSystem.mockImplementationOnce(async (_db, fn) => {
      transactionOpen = true;
      try {
        return await fn(mocks.db);
      } finally {
        transactionOpen = false;
      }
    });
    mocks.sendLifecycleEmail.mockImplementationOnce(async (opts) => {
      expect(transactionOpen).toBe(false);
      await opts.send();
    });

    const response = await POST(stripeRequest());

    expect(response.status).toBe(200);
    expect(mocks.sendPaymentReceiptEmail).toHaveBeenCalledOnce();
  });

  it("self-heals subscription state from a positive paid invoice", async () => {
    process.env.STRIPE_PRICE_CLOUD_LOCATION = PRICE_ID;
    mocks.constructSubscriptionWebhookEvent.mockResolvedValue(
      invoicePaymentSucceededEvent(SUBSCRIPTION_ID),
    );
    mocks.retrieveSubscription.mockResolvedValueOnce(
      stripeSubscription("active"),
    );
    mocks.updateReturns.push([{ id: PRACTICE_ID }]);
    mocks.selectResults.push([
      {
        id: PRACTICE_ID,
        email: "owner@example.com",
        name: "Westside Vet",
        timezone: "America/Los_Angeles",
      },
    ]);
    invokeLifecycleSendOnce();

    const response = await POST(stripeRequest());

    await expect(response.json()).resolves.toEqual({ received: true });
    expect(mocks.retrieveSubscription).toHaveBeenCalledWith(SUBSCRIPTION_ID);
    expect(mocks.updateSet).toHaveBeenCalledWith(
      expect.objectContaining({
        subscriptionTier: "cloud",
        billingStatus: "active",
        stripeSubscriptionId: SUBSCRIPTION_ID,
      }),
    );
    expect(mocks.claimStripeEvent).toHaveBeenCalledWith(mocks.db, {
      eventId: "evt_invoice_paid",
      endpoint: "subscription",
      eventType: "invoice.payment_succeeded",
      evidence: {
        eventCreatedAt: new Date(EVENT_CREATED * 1000),
        objectId: "in_paid",
        evidenceKind: "positive_subscription_invoice_paid",
        amountCents: 7900,
        currency: "usd",
      },
    });
    expect(mocks.attachStripeEventPractice).toHaveBeenCalledWith(mocks.db, {
      eventId: "evt_invoice_paid",
      endpoint: "subscription",
      practiceId: PRACTICE_ID,
    });
    expect(
      mocks.projectStripeConversionMilestonesForEvent,
    ).toHaveBeenCalledWith(mocks.db, "evt_invoice_paid");
    expect(mocks.sendPaymentReceiptEmail).toHaveBeenCalledOnce();
  });

  it("skips subscription receipts when the billing contact is blank", async () => {
    mocks.constructSubscriptionWebhookEvent.mockResolvedValue(
      invoicePaymentSucceededEvent(),
    );
    mocks.selectResults.push([
      {
        id: PRACTICE_ID,
        email: "   ",
        name: "Westside Vet",
        timezone: "America/Los_Angeles",
      },
    ]);

    const response = await POST(stripeRequest());

    await expect(response.json()).resolves.toEqual({ received: true });
    expect(mocks.sendLifecycleEmail).not.toHaveBeenCalled();
    expect(mocks.sendPaymentReceiptEmail).not.toHaveBeenCalled();
  });

  it("normalizes subscription dunning contacts before claiming and sending", async () => {
    mocks.constructSubscriptionWebhookEvent.mockResolvedValue(
      invoicePaymentFailedEvent(),
    );
    mocks.retrieveSubscription.mockResolvedValueOnce(
      stripeSubscription("past_due"),
    );
    mocks.updateReturns.push([{ id: PRACTICE_ID }]);
    mocks.selectResults.push([
      {
        id: PRACTICE_ID,
        email: " Owner@Example.COM ",
        name: "Westside Vet",
        timezone: "America/Los_Angeles",
      },
    ]);
    mocks.selectResults.push([
      {
        id: PRACTICE_ID,
        email: " Owner@Example.COM ",
        name: "Westside Vet",
        timezone: "America/Los_Angeles",
      },
    ]);
    invokeLifecycleSendOnce();

    const response = await POST(stripeRequest());

    await expect(response.json()).resolves.toEqual({ received: true });
    expect(mocks.updateSet).toHaveBeenCalledWith(
      expect.objectContaining({ billingStatus: "past_due" }),
    );
    expect(mocks.sendLifecycleEmail).toHaveBeenCalledWith(
      expect.objectContaining({
        practiceId: PRACTICE_ID,
        to: "owner@example.com",
        emailType: "dunning",
        dedupeKey: "lc:dunning:in_failed:2",
      }),
    );
    expect(mocks.sendPaymentFailedEmail).toHaveBeenCalledWith({
      to: "owner@example.com",
      practiceName: "Westside Vet",
      amount: "$79.00",
      nextRetryDate: "June 30, 2026",
      idempotencyKey: "lc:dunning:in_failed:2",
    });
  });

  it("still marks the practice past_due when the dunning contact is blank", async () => {
    mocks.constructSubscriptionWebhookEvent.mockResolvedValue(
      invoicePaymentFailedEvent(),
    );
    mocks.retrieveSubscription.mockResolvedValueOnce(
      stripeSubscription("past_due"),
    );
    mocks.updateReturns.push([{ id: PRACTICE_ID }]);
    mocks.selectResults.push([
      {
        id: PRACTICE_ID,
        email: "\t",
        name: "Westside Vet",
        timezone: "America/Los_Angeles",
      },
    ]);

    const response = await POST(stripeRequest());

    await expect(response.json()).resolves.toEqual({ received: true });
    expect(mocks.updateSet).toHaveBeenCalledWith(
      expect.objectContaining({ billingStatus: "past_due" }),
    );
    expect(mocks.sendLifecycleEmail).not.toHaveBeenCalled();
    expect(mocks.sendPaymentFailedEmail).not.toHaveBeenCalled();
  });

  it("does not let a delayed failed invoice overwrite terminal unpaid state", async () => {
    mocks.constructSubscriptionWebhookEvent.mockResolvedValue(
      invoicePaymentFailedEvent(),
    );
    mocks.retrieveSubscription.mockResolvedValueOnce(
      stripeSubscription("unpaid"),
    );
    mocks.updateReturns.push([{ id: PRACTICE_ID }]);
    mocks.selectResults.push([
      {
        id: PRACTICE_ID,
        email: "owner@example.com",
        name: "Westside Vet",
        timezone: "UTC",
      },
    ]);

    const response = await POST(stripeRequest());

    expect(response.status).toBe(200);
    expect(mocks.updateSet).toHaveBeenCalledWith(
      expect.objectContaining({ billingStatus: "unpaid" }),
    );
    expect(mocks.sendLifecycleEmail).not.toHaveBeenCalled();
  });

  it("suppresses stale dunning after billing status changes under the send lock", async () => {
    mocks.constructSubscriptionWebhookEvent.mockResolvedValue(
      invoicePaymentFailedEvent(),
    );
    mocks.retrieveSubscription.mockResolvedValueOnce(
      stripeSubscription("past_due"),
    );
    mocks.updateReturns.push([{ id: PRACTICE_ID }]);
    mocks.selectResults.push([
      {
        id: PRACTICE_ID,
        email: "owner@example.com",
        name: "Westside Vet",
        timezone: "UTC",
      },
    ]);
    mocks.selectResults.push([]);
    invokeLifecycleSendOnce();

    const response = await POST(stripeRequest());

    expect(response.status).toBe(200);
    expect(mocks.sendLifecycleEmail).toHaveBeenCalledWith(
      expect.objectContaining({ stillEligible: expect.any(Function) }),
    );
    expect(mocks.sendPaymentFailedEmail).not.toHaveBeenCalled();
  });

  // Stripe reports a failed bank payment about a second before it marks the
  // subscription past due, so the subscription still reads as active.
  function failedBankPayment(invoiceStatus: "open" | "paid") {
    const event = invoicePaymentFailedEvent();
    Object.assign(event.data.object, {
      amount_due: 99,
      attempt_count: 0,
      next_payment_attempt: null,
    });
    mocks.constructSubscriptionWebhookEvent.mockResolvedValue(event);
    mocks.retrieveSubscription.mockResolvedValueOnce(
      stripeSubscription("active"),
    );
    mocks.retrieveInvoice.mockResolvedValueOnce({
      id: "in_failed",
      status: invoiceStatus,
    });
    mocks.updateReturns.push([{ id: PRACTICE_ID }]);
    const practice = {
      id: PRACTICE_ID,
      email: "owner@example.com",
      name: "Westside Vet",
      timezone: "UTC",
    };
    mocks.selectResults.push([practice]);
    return practice;
  }

  it("emails a clinic whose bank payment failed before Stripe marks it past due", async () => {
    const practice = failedBankPayment("open");
    mocks.selectResults.push([practice]);
    invokeLifecycleSendOnce();

    const response = await POST(stripeRequest());

    expect(response.status).toBe(200);
    expect(mocks.retrieveInvoice).toHaveBeenCalledWith("in_failed");
    expect(mocks.sendPaymentFailedEmail).toHaveBeenCalledWith({
      to: "owner@example.com",
      practiceName: "Westside Vet",
      amount: "$0.99",
      nextRetryDate: undefined,
      idempotencyKey: "lc:dunning:in_failed:0",
    });
  });

  it("does not email about a failed payment that has since been paid", async () => {
    failedBankPayment("paid");

    const response = await POST(stripeRequest());

    expect(response.status).toBe(200);
    expect(mocks.sendLifecycleEmail).not.toHaveBeenCalled();
    expect(mocks.sendPaymentFailedEmail).not.toHaveBeenCalled();
  });

  it("keeps destructive and customer webhook updates active-practice scoped", () => {
    expect(ROUTE_SOURCE).toContain(
      "eq(practices.stripeSubscriptionId, sub.id)",
    );
    expect(ROUTE_SOURCE).toMatch(
      /eq\(practices\.stripeCustomerId, customerId\),\s*isNull\(practices\.deletedAt\)/s,
    );
    expect(ROUTE_SOURCE).toMatch(
      /eq\(practices\.id, practiceId\),\s*isNull\(practices\.deletedAt\)/s,
    );
  });
});


describe("OpenVPM webhook account isolation", () => {
  it("uses its own subscription client and scopes signed completion to OpenVPM clinics", async () => {
    mocks.constructSubscriptionWebhookEvent.mockResolvedValue(checkoutCompletedEvent());
    mocks.retrieveOpenvpmSubscription.mockResolvedValue(stripeSubscription("trialing"));
    mocks.updateReturns.push([{ id: PRACTICE_ID }], [{ id: PRACTICE_ID }]);
    const response = await OPENVPM_POST(stripeRequest());
    expect(response.status).toBe(200);
    expect(mocks.constructSubscriptionWebhookEvent).toHaveBeenCalledWith("{}", "sig", "openvpm");
    expect(mocks.retrieveOpenvpmSubscription).toHaveBeenCalledWith(SUBSCRIPTION_ID);
    expect(mocks.retrieveSubscription).not.toHaveBeenCalled();
    const dialect = new PgDialect();
    for (const [condition] of mocks.updateWhere.mock.calls) {
      const query = dialect.sqlToQuery(condition as never);
      expect(query.sql).toContain('"practices"."stripe_billing_account"');
      expect(query.params).toContain("openvpm");
    }
  });

  it("cannot grant a trial when the signed clinic link belongs to the other account", async () => {
    mocks.constructSubscriptionWebhookEvent.mockResolvedValue(checkoutCompletedEvent());
    // The account predicate matches no legacy clinic, even with valid metadata.
    mocks.updateReturns.push([]);
    const response = await OPENVPM_POST(stripeRequest());
    expect(response.status).toBe(200);
    expect(mocks.retrieveOpenvpmSubscription).not.toHaveBeenCalled();
    expect(mocks.syncPracticeSubscriptionQuantities).not.toHaveBeenCalled();
    expect(mocks.attachStripeEventPractice).not.toHaveBeenCalled();
    expect(mocks.updateSet).not.toHaveBeenCalledWith(expect.objectContaining({ billingStatus: "trialing" }));
  });
});
