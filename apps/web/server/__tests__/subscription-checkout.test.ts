import { readFileSync } from "node:fs";
import type { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { afterEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  createSubscriptionCheckoutSession: vi.fn(async () => ({
    url: "https://checkout.stripe.com/subscription-checkout",
  })),
  createBillingPortalSession: vi.fn(async () => ({
    url: "https://billing.stripe.com/billing-portal",
  })),
  countBillableLocationsAndSeats: vi.fn(async () => ({
    locationCount: 2,
    billableSeatCount: 4,
  })),
  readBillingSyncState: vi.fn(async () => null),
  syncPracticeSubscriptionQuantities: vi.fn(),
  practiceUsageSummary: vi.fn(async (): Promise<unknown> => null),
  recordAuditLog: vi.fn(async () => undefined),
}));

vi.mock("@/lib/stripe", () => ({
  createSubscriptionCheckoutSession: mocks.createSubscriptionCheckoutSession,
  createBillingPortalSession: mocks.createBillingPortalSession,
}));

vi.mock("@/lib/app-url", () => ({
  appBaseUrl: () => "https://app.example.com",
}));

vi.mock("@/lib/billing/subscription-sync", () => ({
  countBillableLocationsAndSeats: mocks.countBillableLocationsAndSeats,
  readBillingSyncState: mocks.readBillingSyncState,
  syncPracticeSubscriptionQuantities: mocks.syncPracticeSubscriptionQuantities,
}));

vi.mock("@/lib/billing/usage", () => ({
  practiceUsageSummary: mocks.practiceUsageSummary,
}));

vi.mock("@/lib/audit", () => ({
  recordAuditLog: mocks.recordAuditLog,
}));

vi.mock("@/lib/tenant-db", () => ({
  withTenant: async (
    db: unknown,
    _practiceId: string,
    fn: (tx: unknown) => Promise<unknown>
  ) => fn(db),
  withSystem: async (db: unknown, fn: (tx: unknown) => Promise<unknown>) =>
    fn(db),
}));

const { subscriptionRouter } = await import("../routers/subscription");
const { createRouter } = await import("../trpc");


const PRACTICE_ID = "00000000-0000-0000-0000-0000000000aa";
const USER_ID = "00000000-0000-0000-0000-000000000001";

function callerWithDb(db: Record<string, unknown>) {
  const session = {
    user: {
      id: USER_ID,
      email: "admin@example.com",
      name: "Admin User",
      role: "admin",
      practiceId: PRACTICE_ID,
    },
  };
  return createRouter({ subscription: subscriptionRouter }).createCaller({ db, session } as never).subscription;
}

function createDb(selectResults: unknown[][]) {
  const results = [...selectResults];
  const select = vi.fn(() => {
    const result = results.shift() ?? [];
    const builder = {
      from: () => builder,
      where: () => builder,
      limit: () => builder,
      for: async () => result,
      then: (
        resolve: (value: unknown[]) => unknown,
        reject?: (error: unknown) => unknown,
      ) => Promise.resolve(result).then(resolve, reject),
    };
    return builder;
  });

  const updates: { values: unknown; where: SQL }[] = [];
  const update = vi.fn(() => ({
    set: (values: unknown) => ({
      where: async (where: SQL) => void updates.push({ values, where }),
    }),
  }));

  return {
    select,
    update,
    updates,
    execute: vi.fn(async () => undefined),
    transaction: async (fn: (tx: unknown) => unknown) => fn({ select }),
  };
}

function practice(overrides: Record<string, unknown> = {}) {
  return {
    tier: "free",
    billingStatus: "none",
    trialEndsAt: null,
    stripeCustomerId: null,
    stripeSubscriptionId: null,
    email: "practice@example.com",
    ...overrides,
  };
}

afterEach(() => {
  vi.useRealTimers();
  vi.clearAllMocks();
  vi.unstubAllEnvs();
  mocks.createSubscriptionCheckoutSession.mockResolvedValue({
    url: "https://checkout.stripe.com/subscription-checkout",
  });
  mocks.createBillingPortalSession.mockResolvedValue({
    url: "https://billing.stripe.com/billing-portal",
  });
  mocks.countBillableLocationsAndSeats.mockResolvedValue({
    locationCount: 2,
    billableSeatCount: 4,
  });
  mocks.readBillingSyncState.mockResolvedValue(null);
  mocks.practiceUsageSummary.mockResolvedValue(null);
});

describe("subscription checkout", () => {
  it("keeps active-practice invariants explicit after practice checks", () => {
    const source = readFileSync("server/routers/subscription.ts", "utf8");

    expect(source).toContain("throw practiceNotFound()");
    expect(source).toContain('tier: practice.tier ?? "free"');
    expect(source).toContain("customerId: practice.stripeCustomerId ?? undefined");
    expect(source).toContain("if (!practice.stripeCustomerId)");
    expect(source).toContain("const checkoutUrl = result?.url");
    expect(source).toContain("if (!isSafeCheckoutRedirectUrl(checkoutUrl))");
    expect(source).toContain("const portalUrl = result?.url");
    expect(source).toContain("if (!isSafeCheckoutRedirectUrl(portalUrl))");
    expect(source).not.toContain("if (!result?.url)");
    expect(source).not.toContain("if (!result)");
    expect(source).not.toContain("practice?.");
  });

  it("marks Cloud purchasable with only the location price configured", async () => {
    vi.stubEnv("HOSTED_BILLING_ENABLED", "true");
    vi.stubEnv("STRIPE_PRICE_CLOUD_LOCATION", "price_location");
    vi.stubEnv("STRIPE_PRICE_CLOUD_USER", "");

    const db = createDb([[practice()]]);
    const result = await callerWithDb(db).get();

    expect(result.billingEnforced).toBe(true);
    expect(result.plans.find((plan) => plan.tier === "cloud")).toMatchObject({
      purchasable: true,
      seatUnitPriceMonthlyUsd: 0,
    });
  });

  it("reads subscription status without syncing Stripe quantities", async () => {
    vi.stubEnv("HOSTED_BILLING_ENABLED", "true");
    vi.stubEnv("STRIPE_PRICE_CLOUD_LOCATION", "price_location");
    mocks.readBillingSyncState.mockResolvedValueOnce({
      status: "ok",
      message: "Synced 2 location(s), unlimited staff.",
      updatedAt: "2026-06-27T12:00:00.000Z",
      locationCount: 2,
      billableSeatCount: 4,
    } as never);
    const db = createDb([
      [
        practice({
          tier: "cloud",
          billingStatus: "active",
          timezone: "America/Los_Angeles",
          stripeCustomerId: "cus_123",
          stripeSubscriptionId: "sub_123",
        }),
      ],
    ]);

    await expect(callerWithDb(db).get()).resolves.toMatchObject({
      billingEnforced: true,
      hasBillingAccount: true,
      hasSubscription: true,
      locationCount: 2,
      billableSeatCount: 4,
      timezone: "America/Los_Angeles",
      billingSyncStatus: {
        status: "ok",
        message: "Synced 2 location(s), unlimited staff.",
      },
    });
    expect(mocks.syncPracticeSubscriptionQuantities).not.toHaveBeenCalled();
    expect(mocks.readBillingSyncState).toHaveBeenCalledWith(db, PRACTICE_ID);
  });

  it("rejects a second Checkout when a Stripe subscription is already connected", async () => {
    vi.stubEnv("STRIPE_PRICE_CLOUD_LOCATION", "price_location");
    const db = createDb([
      [
        practice({
          billingStatus: "trialing",
          stripeCustomerId: "cus_123",
          stripeSubscriptionId: "sub_123",
        }),
      ],
    ]);

    await expect(
      callerWithDb(db).createCheckout({ tier: "cloud" })
    ).rejects.toMatchObject({
      code: "PRECONDITION_FAILED",
      message:
        "A subscription is already connected. Manage it from Plan & Billing.",
    });
    expect(mocks.createSubscriptionCheckoutSession).not.toHaveBeenCalled();
    expect(mocks.countBillableLocationsAndSeats).not.toHaveBeenCalled();
  });

  it("does not call Stripe checkout or portal providers while held", async () => {
    vi.stubEnv("STRIPE_PRICE_CLOUD_LOCATION", "price_location");
    const db = createDb([
      [practice({ recoveryHold: true })],
      [practice({ stripeCustomerId: "cus_123", recoveryHold: true })],
    ]);
    const caller = callerWithDb(db);

    await expect(
      caller.createCheckout({ tier: "cloud" }),
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
    await expect(caller.openBillingPortal()).rejects.toMatchObject({
      code: "PRECONDITION_FAILED",
    });
    expect(mocks.createSubscriptionCheckoutSession).not.toHaveBeenCalled();
    expect(mocks.createBillingPortalSession).not.toHaveBeenCalled();
  });

  it("rejects billing reads and actions when the practice is missing or deleted", async () => {
    vi.stubEnv("STRIPE_PRICE_CLOUD_LOCATION", "price_location");
    const db = createDb([[], [], []]);
    const caller = callerWithDb(db);

    await expect(caller.get()).rejects.toMatchObject({
      code: "NOT_FOUND",
      message: "Practice not found",
    });

    await expect(caller.createCheckout({ tier: "cloud" })).rejects.toMatchObject({
      code: "NOT_FOUND",
      message: "Practice not found",
    });

    await expect(caller.openBillingPortal()).rejects.toMatchObject({
      code: "NOT_FOUND",
      message: "Practice not found",
    });

    expect(mocks.countBillableLocationsAndSeats).not.toHaveBeenCalled();
    expect(mocks.readBillingSyncState).not.toHaveBeenCalled();
    expect(mocks.createSubscriptionCheckoutSession).not.toHaveBeenCalled();
    expect(mocks.createBillingPortalSession).not.toHaveBeenCalled();
  });

  it("offers the discounted first month to a new clinic", async () => {
    vi.stubEnv("STRIPE_PRICE_CLOUD_LOCATION", "price_location");

    const db = createDb([[practice()]]);

    await expect(
      callerWithDb(db).createCheckout({ tier: "cloud" })
    ).resolves.toEqual({ url: "https://checkout.stripe.com/subscription-checkout" });

    expect(mocks.createSubscriptionCheckoutSession).toHaveBeenCalledWith(
      expect.objectContaining({
        lineItems: [{ priceId: "price_location", quantity: 2 }],
        practiceId: PRACTICE_ID,
        customerId: undefined,
        customerEmail: "practice@example.com",
        trialEnd: null,
        firstMonthOffer: true,
        billingCadence: "month",
        source: "settings",
        successUrl:
          "https://app.example.com/settings?tab=billing&checkout=success&plan=month",
        cancelUrl:
          "https://app.example.com/settings?tab=billing&checkout=cancelled&plan=month",
      })
    );
  });

  it("returns the preview to the same staff page on completion or cancellation", async () => {
    vi.stubEnv("HOSTED_BILLING_ENABLED", "true");
    vi.stubEnv("HOSTED_PREVIEW_ALLOTMENTS_ENABLED", "true");
    vi.stubEnv("STRIPE_PRICE_CLOUD_LOCATION", "price_location");
    const caller = callerWithDb(createDb([[practice()]]));
    const returnTo = "/schedule?view=week";
    await caller.createCheckout({ returnTo });
    expect(mocks.createSubscriptionCheckoutSession).toHaveBeenCalledWith(expect.objectContaining({
      successUrl: "https://app.example.com/schedule?view=week&checkout=success&from=preview",
      cancelUrl: "https://app.example.com/schedule?view=week&checkout=cancelled&from=preview",
      firstMonthOffer: true,
    }));
    await expect(caller.createCheckout({ returnTo: "//elsewhere.example/" })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    vi.stubEnv("HOSTED_PREVIEW_ALLOTMENTS_ENABLED", "false");
    await expect(caller.createCheckout({ returnTo })).rejects.toMatchObject({ code: "BAD_REQUEST" });
  });

  it("does not repeat the introductory discount for a returning customer", async () => {
    vi.stubEnv("STRIPE_PRICE_CLOUD_LOCATION", "price_monthly");
    const db = createDb([[practice({ stripeCustomerId: "cus_existing", billingStatus: "canceled" })]]);
    await callerWithDb(db).createCheckout({ tier: "cloud" });
    expect(mocks.createSubscriptionCheckoutSession).toHaveBeenCalledWith(
      expect.objectContaining({ firstMonthOffer: false, trialEnd: null }),
    );
  });

  it("uses the configured annual price when annual billing is selected", async () => {
    vi.stubEnv("STRIPE_PRICE_CLOUD_LOCATION", "price_monthly");
    vi.stubEnv("STRIPE_PRICE_CLOUD_LOCATION_ANNUAL", "price_annual");
    const db = createDb([[practice({ billingStatus: "trialing" })]]);

    await expect(
      callerWithDb(db).createCheckout({
        tier: "cloud",
        billingCadence: "year",
      }),
    ).resolves.toEqual({ url: "https://checkout.stripe.com/subscription-checkout" });

    expect(mocks.createSubscriptionCheckoutSession).toHaveBeenCalledWith(
      expect.objectContaining({
        lineItems: [{ priceId: "price_annual", quantity: 2 }],
        billingCadence: "year",
        firstMonthOffer: false,
        source: "settings",
      }),
    );
  });

  it("normalizes checkout billing contacts and falls back to the admin email", async () => {
    vi.stubEnv("STRIPE_PRICE_CLOUD_LOCATION", "price_location");

    const db = createDb([
      [
        practice({
          email: " Practice.Owner@Example.COM ",
        }),
      ],
      [
        practice({
          email: "   ",
        }),
      ],
    ]);
    const caller = callerWithDb(db);

    await expect(caller.createCheckout({ tier: "cloud" })).resolves.toEqual({
      url: "https://checkout.stripe.com/subscription-checkout",
    });
    await expect(caller.createCheckout({ tier: "cloud" })).resolves.toEqual({
      url: "https://checkout.stripe.com/subscription-checkout",
    });

    expect(mocks.createSubscriptionCheckoutSession).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        customerEmail: "practice.owner@example.com",
      })
    );
    expect(mocks.createSubscriptionCheckoutSession).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        customerEmail: "admin@example.com",
      })
    );
  });

  it("continues the active trial end instead of granting a fresh trial", async () => {
    vi.stubEnv("STRIPE_PRICE_CLOUD_LOCATION", "price_location");
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-06-27T12:00:00Z"));
    const trialEndsAt = new Date("2026-07-04T12:00:00Z");
    const db = createDb([
      [
        practice({
          billingStatus: "trialing",
          trialEndsAt,
          stripeCustomerId: "cus_123",
        }),
      ],
    ]);

    await expect(
      callerWithDb(db).createCheckout({ tier: "cloud" })
    ).resolves.toEqual({ url: "https://checkout.stripe.com/subscription-checkout" });

    expect(mocks.createSubscriptionCheckoutSession).toHaveBeenCalledWith(
      expect.objectContaining({
        customerId: "cus_123",
        trialEnd: trialEndsAt,
        firstMonthOffer: false,
      })
    );
  });

  it("still opens in the last two days of a trial, which Stripe would refuse as too soon", async () => {
    vi.stubEnv("STRIPE_PRICE_CLOUD_LOCATION", "price_location");
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-06-27T12:00:00Z"));
    const trialEndsAt = new Date("2026-06-28T09:30:00Z");
    const db = createDb([
      [practice({ billingStatus: "trialing", trialEndsAt })],
    ]);

    await callerWithDb(db).createCheckout({ tier: "cloud" });

    expect(mocks.createSubscriptionCheckoutSession).toHaveBeenCalledWith(
      expect.objectContaining({
        // The next full hour that is safely more than 48 hours away.
        trialEnd: new Date("2026-06-29T13:00:00Z"),
        firstMonthOffer: false,
      })
    );
  });

  it("gives an ended trial the first-month price instead of a second trial", async () => {
    vi.stubEnv("STRIPE_PRICE_CLOUD_LOCATION", "price_location");
    vi.stubEnv("STRIPE_PRICE_CLOUD_LOCATION_ANNUAL", "price_annual");
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-06-27T12:00:00Z"));
    const ended = practice({
      billingStatus: "trialing",
      trialEndsAt: new Date("2026-06-01T12:00:00Z"),
    });
    const caller = callerWithDb(createDb([[ended], [ended]]));

    await expect(caller.createCheckout({ tier: "cloud" })).resolves.toEqual({
      url: "https://checkout.stripe.com/subscription-checkout",
    });
    await caller.createCheckout({ tier: "cloud", billingCadence: "year" });

    expect(mocks.createSubscriptionCheckoutSession).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        lineItems: [{ priceId: "price_location", quantity: 2 }],
        trialEnd: null,
        firstMonthOffer: true,
      }),
    );
    // The offer is a monthly price, so annual billing starts at full price.
    expect(mocks.createSubscriptionCheckoutSession).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        lineItems: [{ priceId: "price_annual", quantity: 2 }],
        trialEnd: null,
        firstMonthOffer: false,
      }),
    );
  });

  it("never combines a trial with the offer, even as the trial ends", async () => {
    vi.stubEnv("STRIPE_PRICE_CLOUD_LOCATION", "price_location");
    vi.useFakeTimers();
    const trialEndsAt = new Date("2026-06-27T12:00:00Z");
    const caller = callerWithDb(
      createDb(
        Array.from({ length: 3 }, () => [
          practice({ billingStatus: "trialing", trialEndsAt }),
        ]),
      ),
    );
    for (const fromEnd of [-1, 0, 1]) {
      vi.setSystemTime(new Date(trialEndsAt.getTime() + fromEnd));
      await caller.createCheckout({ tier: "cloud" });
    }
    const calls = mocks.createSubscriptionCheckoutSession.mock
      .calls as unknown as [{ trialEnd: Date | null; firstMonthOffer: boolean }][];
    expect(calls.map(([data]) => [!!data.trialEnd, data.firstMonthOffer])).toEqual([
      [true, false],
      [false, true],
      [false, true],
    ]);
  });

  it("tells the billing page the same first price that Checkout charges", async () => {
    vi.stubEnv("HOSTED_BILLING_ENABLED", "true");
    vi.stubEnv("STRIPE_PRICE_CLOUD_LOCATION", "price_location");
    const past = new Date(Date.now() - 60_000);
    const future = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
    for (const [clinic, offered] of [
      [practice(), true],
      [practice({ billingStatus: "trialing", trialEndsAt: past }), true],
      [practice({ billingStatus: "trialing", trialEndsAt: future }), false],
      [practice({ billingStatus: "canceled", stripeCustomerId: "cus_1" }), false],
    ] as const) {
      mocks.createSubscriptionCheckoutSession.mockClear();
      const caller = callerWithDb(createDb([[clinic], [clinic]]));
      await expect(caller.get()).resolves.toMatchObject({ firstMonthOffer: offered });
      await caller.createCheckout({ tier: "cloud" });
      expect(mocks.createSubscriptionCheckoutSession).toHaveBeenCalledWith(
        expect.objectContaining({ firstMonthOffer: offered }),
      );
    }

    // Self-hosted clinics have no subscription to discount.
    vi.stubEnv("HOSTED_BILLING_ENABLED", "false");
    await expect(
      callerWithDb(createDb([[practice()]])).get(),
    ).resolves.toMatchObject({ firstMonthOffer: false });
  });

  it("fails closed when Stripe does not return a hosted checkout URL", async () => {
    vi.stubEnv("STRIPE_PRICE_CLOUD_LOCATION", "price_location");
    mocks.createSubscriptionCheckoutSession.mockResolvedValueOnce({
      url: null,
    } as never);
    const db = createDb([[practice()]]);

    await expect(
      callerWithDb(db).createCheckout({ tier: "cloud" })
    ).rejects.toMatchObject({
      code: "PRECONDITION_FAILED",
      message: "Billing is not configured on this server.",
    });
  });

  it("fails closed when Stripe returns an unsafe hosted checkout URL", async () => {
    vi.stubEnv("STRIPE_PRICE_CLOUD_LOCATION", "price_location");
    mocks.createSubscriptionCheckoutSession.mockResolvedValueOnce({
      url: "http://stripe.example/subscription-checkout",
    } as never);
    const db = createDb([[practice()]]);

    await expect(
      callerWithDb(db).createCheckout({ tier: "cloud" })
    ).rejects.toMatchObject({
      code: "PRECONDITION_FAILED",
      message: "Billing is not configured on this server.",
    });
  });

  it("fails closed when Stripe returns an unsafe billing portal URL", async () => {
    mocks.createBillingPortalSession.mockResolvedValueOnce({
      url: "javascript:alert(1)",
    } as never);
    const db = createDb([[practice({ stripeCustomerId: "cus_123" })]]);

    await expect(callerWithDb(db).openBillingPortal()).rejects.toMatchObject({
      code: "PRECONDITION_FAILED",
      message: "Billing is not configured on this server.",
    });
  });
});


describe("per-clinic subscription account", () => {
  it("uses OpenVPM prices and portal for new clinics while existing clinics stay on legacy", async () => {
    vi.stubEnv("STRIPE_OPENVPM_ACCOUNT_ID", "acct_openvpm");
    vi.stubEnv("STRIPE_PRICE_CLOUD_LOCATION", "price_legacy");
    vi.stubEnv("STRIPE_OPENVPM_PRICE_CLOUD_LOCATION", "price_openvpm");
    const db = createDb([
      [practice({ stripeBillingAccount: "openvpm" })],
      [practice({ stripeCustomerId: "cus_legacy" })],
      [practice({ stripeBillingAccount: "openvpm", stripeCustomerId: "cus_openvpm" })],
      [practice({ stripeCustomerId: "cus_legacy" })],
    ]);
    const caller = callerWithDb(db);
    await caller.createCheckout({ tier: "cloud" });
    await caller.createCheckout({ tier: "cloud" });
    await caller.openBillingPortal();
    await caller.openBillingPortal();
    expect(mocks.createSubscriptionCheckoutSession).toHaveBeenNthCalledWith(1, expect.objectContaining({
      billingAccount: "openvpm", lineItems: [{ priceId: "price_openvpm", quantity: 2 }], firstMonthOffer: true,
    }));
    expect(mocks.createSubscriptionCheckoutSession).toHaveBeenNthCalledWith(2, expect.objectContaining({
      lineItems: [{ priceId: "price_legacy", quantity: 2 }],
    }));
    expect(mocks.createSubscriptionCheckoutSession).toHaveBeenNthCalledWith(2, expect.not.objectContaining({ billingAccount: "openvpm" }));
    expect(mocks.createBillingPortalSession).toHaveBeenNthCalledWith(1, expect.objectContaining({ billingAccount: "openvpm", customerId: "cus_openvpm" }));
    expect(mocks.createBillingPortalSession).toHaveBeenNthCalledWith(2, expect.not.objectContaining({ billingAccount: "openvpm" }));
  });

  it("moves a clinic that was never billed to the new account before opening Checkout", async () => {
    vi.stubEnv("STRIPE_OPENVPM_ACCOUNT_ID", "acct_openvpm");
    vi.stubEnv("STRIPE_PRICE_CLOUD_LOCATION", "price_legacy");
    vi.stubEnv("STRIPE_OPENVPM_PRICE_CLOUD_LOCATION", "price_openvpm");
    // Billing shows the plan that Checkout will sell, before anything is saved.
    const before = createDb([[practice()]]);
    await expect(callerWithDb(before).get()).resolves.toMatchObject({
      billingOptions: [{ cadence: "month", purchasable: true }, { cadence: "year", purchasable: false }],
    });
    expect(before.update).not.toHaveBeenCalled();

    const db = createDb([[practice({ stripeBillingAccount: "openvpm" })]]);
    await callerWithDb(db).createCheckout({ tier: "cloud" });
    // Saved ahead of the shared row lock, and only for a clinic with no billing.
    expect(db.update.mock.invocationCallOrder[0]!).toBeLessThan(db.select.mock.invocationCallOrder[0]!);
    expect(db.updates).toHaveLength(1);
    expect(db.updates[0]!.values).toEqual({ stripeBillingAccount: "openvpm" });
    const where = new PgDialect().sqlToQuery(db.updates[0]!.where);
    expect(where.params).toEqual([PRACTICE_ID, false]);
    for (const column of ["deleted_at", "stripe_billing_account", "stripe_customer_id", "stripe_subscription_id"]) {
      expect(where.sql).toContain(`"practices"."${column}" is null`);
    }
    expect(mocks.createSubscriptionCheckoutSession).toHaveBeenCalledWith(expect.objectContaining({
      billingAccount: "openvpm", lineItems: [{ priceId: "price_openvpm", quantity: 2 }], firstMonthOffer: true,
    }));
  });

  it("leaves the account alone when there is only one", async () => {
    vi.stubEnv("STRIPE_OPENVPM_ACCOUNT_ID", "");
    vi.stubEnv("STRIPE_PRICE_CLOUD_LOCATION", "price_legacy");
    const db = createDb([[practice()]]);
    await callerWithDb(db).createCheckout({ tier: "cloud" });
    expect(db.update).not.toHaveBeenCalled();
    expect(mocks.createSubscriptionCheckoutSession).toHaveBeenCalledWith(expect.objectContaining({
      lineItems: [{ priceId: "price_legacy", quantity: 2 }],
    }));
  });

  it("fails closed for unrecognized account ownership and missing dedicated prices", async () => {
    vi.stubEnv("STRIPE_PRICE_CLOUD_LOCATION", "price_legacy");
    const db = createDb([[practice({ stripeBillingAccount: "other" })], [practice({ stripeBillingAccount: "openvpm" })]]);
    const caller = callerWithDb(db);
    await expect(caller.createCheckout({ tier: "cloud" })).rejects.toThrow("Unrecognized subscription billing account");
    await expect(caller.createCheckout({ tier: "cloud" })).rejects.toThrow("isn't available");
    expect(mocks.createSubscriptionCheckoutSession).not.toHaveBeenCalled();
  });
});
