import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  retrieve: vi.fn(),
  migrate: vi.fn(),
  update: vi.fn(),
  create: vi.fn(),
  del: vi.fn(),
  withSystem: vi.fn(),
}));

vi.mock("@/lib/stripe", () => ({
  stripe: {
    subscriptions: { retrieve: mocks.retrieve, migrate: mocks.migrate },
    subscriptionItems: {
      update: mocks.update,
      create: mocks.create,
      del: mocks.del,
    },
  },
}));

vi.mock("@/lib/tenant-db", () => ({
  withSystem: mocks.withSystem,
}));

import {
  countBillableStaffRows,
  syncPracticeSubscriptionQuantities,
  syncSubscriptionsMissingOverage,
} from "../subscription-sync";

afterEach(() => {
  vi.clearAllMocks();
  vi.unstubAllEnvs();
});

describe("countBillableStaffRows", () => {
  it("counts every non-deleted staff user and excludes deleted users", () => {
    expect(
      countBillableStaffRows([
        { deletedAt: null },
        {},
        { deletedAt: new Date("2026-06-01T00:00:00Z") },
        { deletedAt: "2026-06-02T00:00:00Z" },
      ])
    ).toBe(2);
  });
});

describe("billing sync practice scoping", () => {
  const source = readFileSync(
    new URL("../subscription-sync.ts", import.meta.url),
    "utf8"
  );

  it("keeps sync-state reads and writes scoped to active practices", () => {
    expect(source).toMatch(
      /select\(\{ settings: practices\.settings \}\)[\s\S]+?where\(and\(eq\(practices\.id, practiceId\), isNull\(practices\.deletedAt\)\)\)/s
    );
    expect(source).toMatch(
      /update\(practices\)[\s\S]+?where\(and\(eq\(practices\.id, practiceId\), isNull\(practices\.deletedAt\)\)\)/s
    );
    const readState = source.slice(
      source.indexOf("export async function readBillingSyncState"),
      source.indexOf("export async function syncPracticeSubscriptionQuantities")
    );
    expect(readState).toContain("if (!practice) return null;");
    expect(readState).toContain(
      "const settings = (practice.settings ?? {}) as PracticeSettings;"
    );
    expect(readState).not.toContain("practice?.settings");
  });

  it("skips quantity sync when the practice is deleted or missing", () => {
    const syncState = source.slice(
      source.indexOf("export async function syncPracticeSubscriptionQuantities"),
      source.length
    );

    expect(source).toContain("Practice is unavailable for billing sync.");
    expect(source).toMatch(
      /select\(\{\s*stripeSubscriptionId: practices\.stripeSubscriptionId,[\s\S]+?where\(and\(eq\(practices\.id, practiceId\), isNull\(practices\.deletedAt\)\)\)/s
    );
    expect(syncState.indexOf("if (!practice)")).toBeLessThan(
      syncState.indexOf("const counts = await countBillableLocationsAndSeats")
    );
    expect(syncState).toContain("{ locationCount: 0, billableSeatCount: 0 }");
  });

  it("does not call Stripe or count billable rows while held", async () => {
    const locked = vi.fn(async () => [
      { stripeSubscriptionId: "sub_held", recoveryHold: true },
    ]);
    const limit = vi.fn(() => ({ for: locked }));
    const where = vi.fn(() => ({ limit }));
    const from = vi.fn(() => ({ where }));
    const select = vi.fn(() => ({ from }));

    await expect(
      syncPracticeSubscriptionQuantities({
        db: { select } as never,
        practiceId: "practice-held",
      }),
    ).resolves.toMatchObject({
      status: "skipped",
      locationCount: 0,
      billableSeatCount: 0,
    });

    expect(select).toHaveBeenCalledOnce();
    expect(mocks.retrieve).not.toHaveBeenCalled();
    expect(mocks.update).not.toHaveBeenCalled();
    expect(mocks.create).not.toHaveBeenCalled();
  });

  it("attaches missing metered overage items idempotently during sync", () => {
    const syncState = source.slice(
      source.indexOf("export async function attachOverageItems"),
      source.length
    );

    // Checkout carries only the base price; sync adds the metered items and
    // must never duplicate ones that already exist on the subscription.
    expect(syncState).toContain("cloudOveragePriceIds(input.billingAccount)");
    expect(syncState).toContain("!present.has(priceId)");
    expect(syncState).toContain("stripe.subscriptionItems.create({");
  });

  function syncDb(practiceRow: Record<string, unknown>) {
    let selectCall = 0;
    const select = vi.fn(() => {
      const rows = selectCall++ === 0 ? [practiceRow] : [{ c: 2 }];
      const builder: Record<string, unknown> = {};
      builder.from = () => builder;
      builder.where = () => builder;
      builder.limit = () => builder;
      builder.for = async () => rows;
      builder.then = (
        resolve: (value: unknown[]) => unknown,
        reject?: (reason: unknown) => unknown,
      ) => Promise.resolve(rows).then(resolve, reject);
      return builder;
    });
    const sets: unknown[] = [];
    const writeWhere = vi.fn(async () => []);
    const dbUpdate = vi.fn(() => ({
      set: (values: unknown) => {
        sets.push(values);
        return { where: writeWhere };
      },
    }));
    return { db: { select, update: dbUpdate } as never, sets };
  }

  function stubOverageEnv() {
    vi.stubEnv("HOSTED_BILLING_ENABLED", "true");
    vi.stubEnv("STRIPE_PRICE_CLOUD_LOCATION", "price_monthly");
    vi.stubEnv("STRIPE_PRICE_CLOUD_LOCATION_ANNUAL", "price_annual");
    vi.stubEnv("STRIPE_PRICE_AI_ACTION_OVERAGE", "price_ai_action");
    vi.stubEnv("STRIPE_PRICE_SCRIBE_MINUTE_OVERAGE", "price_scribe_minute");
    vi.stubEnv("STRIPE_PRICE_TEXT_SEGMENT_OVERAGE", "price_text_segment");
    vi.stubEnv("STRIPE_PRICE_AI_OVERAGE", "price_ai_old");
    vi.stubEnv("STRIPE_PRICE_SMS_OVERAGE", "price_sms_old");
  }

  it("bills overage on annual plans: migrates to flexible mode, then adds monthly items", async () => {
    stubOverageEnv();
    mocks.retrieve.mockResolvedValue({
      billing_mode: { type: "classic" },
      items: {
        data: [{ id: "si_annual", price: { id: "price_annual" } }],
      },
    });
    const { db, sets } = syncDb({
      stripeSubscriptionId: "sub_annual",
      recoveryHold: false,
    });

    await expect(
      syncPracticeSubscriptionQuantities({ db, practiceId: "practice-annual" }),
    ).resolves.toMatchObject({
      status: "ok",
      billingCadence: "year",
      locationCount: 2,
    });

    expect(mocks.update).toHaveBeenCalledWith("si_annual", { quantity: 2 });
    expect(mocks.migrate).toHaveBeenCalledWith("sub_annual", {
      billing_mode: { type: "flexible" },
    });
    expect(mocks.migrate.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.create.mock.invocationCallOrder[0]!,
    );
    expect(mocks.create.mock.calls.map(([params]) => params)).toEqual([
      { subscription: "sub_annual", price: "price_ai_action", proration_behavior: "none" },
      { subscription: "sub_annual", price: "price_scribe_minute", proration_behavior: "none" },
      { subscription: "sub_annual", price: "price_text_segment", proration_behavior: "none" },
    ]);
    // The allowance follows the billed quantity, and overage reporting is
    // armed only once every overage price is on the subscription.
    expect(sets).toContainEqual(
      expect.objectContaining({
        billedLocationQuantity: 2,
        usageMetersAttachedAt: expect.anything(),
      }),
    );
  });

  it("adds a location without a prorated charge only during the discounted first month", async () => {
    vi.stubEnv("HOSTED_BILLING_ENABLED", "true");
    vi.stubEnv("STRIPE_PRICE_CLOUD_LOCATION", "price_monthly");
    const started = Date.parse("2026-12-21T15:00:00Z") / 1000;
    const renews = Date.parse("2027-01-21T15:00:00Z") / 1000;
    const subscription = (periodStart: number, metadata: Record<string, string>) => ({
      status: "active",
      metadata,
      start_date: started,
      cancel_at: null,
      cancel_at_period_end: false,
      billing_mode: { type: "flexible" },
      items: {
        data: [
          {
            id: "si_location",
            quantity: 1,
            current_period_start: periodStart,
            current_period_end: periodStart + 31 * 24 * 60 * 60,
            price: { id: "price_monthly", unit_amount: 9900, currency: "usd" },
          },
        ],
      },
    });
    const sync = async (stripeSubscription: unknown) => {
      mocks.update.mockClear();
      mocks.retrieve.mockResolvedValue(stripeSubscription);
      const { db } = syncDb({ stripeSubscriptionId: "sub_monthly", recoveryHold: false });
      await syncPracticeSubscriptionQuantities({ db, practiceId: "practice-monthly" });
      return mocks.update.mock.calls;
    };

    await expect(sync(subscription(started, { offer: "first_month" }))).resolves.toEqual([
      ["si_location", { quantity: 2, proration_behavior: "none" }],
    ]);
    for (const regular of [
      subscription(renews, { offer: "first_month" }),
      subscription(started, {}),
    ]) {
      await expect(sync(regular)).resolves.toEqual([["si_location", { quantity: 2 }]]);
    }
  });

  it("retires the earlier tiered prices once the new ones are attached", async () => {
    stubOverageEnv();
    mocks.retrieve.mockResolvedValue({
      billing_mode: { type: "flexible" },
      items: {
        data: [
          { id: "si_monthly", price: { id: "price_monthly" } },
          { id: "si_ai_old", price: { id: "price_ai_old" } },
          { id: "si_sms_old", price: { id: "price_sms_old" } },
          { id: "si_ai", price: { id: "price_ai_action" } },
        ],
      },
    });
    const { db } = syncDb({ stripeSubscriptionId: "sub_m", recoveryHold: false });

    await syncPracticeSubscriptionQuantities({ db, practiceId: "practice-m" });

    // Monthly plans never need a billing-mode migration.
    expect(mocks.migrate).not.toHaveBeenCalled();
    expect(mocks.create.mock.calls.map(([params]) => params.price)).toEqual([
      "price_scribe_minute",
      "price_text_segment",
    ]);
    // Stripe refuses `clear_usage` on a flexible-mode subscription.
    expect(mocks.del).toHaveBeenCalledWith("si_ai_old", {
      proration_behavior: "none",
    });
    expect(mocks.del).toHaveBeenCalledWith("si_sms_old", {
      proration_behavior: "none",
    });
  });

  it("clears usage when retiring the earlier prices on a classic-mode plan", async () => {
    stubOverageEnv();
    mocks.retrieve.mockResolvedValue({
      billing_mode: { type: "classic" },
      items: {
        data: [
          { id: "si_monthly", price: { id: "price_monthly" } },
          { id: "si_ai_old", price: { id: "price_ai_old" } },
        ],
      },
    });
    const { db, sets } = syncDb({ stripeSubscriptionId: "sub_c", recoveryHold: false });

    await expect(
      syncPracticeSubscriptionQuantities({ db, practiceId: "practice-c" }),
    ).resolves.toMatchObject({ status: "ok" });

    expect(mocks.migrate).not.toHaveBeenCalled();
    expect(mocks.del).toHaveBeenCalledWith("si_ai_old", {
      clear_usage: true,
      proration_behavior: "none",
    });
    expect(sets).toContainEqual(
      expect.objectContaining({ usageMetersAttachedAt: expect.anything() }),
    );
  });

  it("retires the earlier prices without clear_usage after migrating an annual plan", async () => {
    stubOverageEnv();
    mocks.retrieve.mockResolvedValue({
      billing_mode: { type: "classic" },
      items: {
        data: [
          { id: "si_annual", price: { id: "price_annual" } },
          { id: "si_ai_old", price: { id: "price_ai_old" } },
        ],
      },
    });
    const { db } = syncDb({ stripeSubscriptionId: "sub_a", recoveryHold: false });

    await syncPracticeSubscriptionQuantities({ db, practiceId: "practice-a" });

    expect(mocks.migrate).toHaveBeenCalledOnce();
    expect(mocks.del).toHaveBeenCalledWith("si_ai_old", {
      proration_behavior: "none",
    });
  });

  it("keeps old items and leaves overage unarmed until every new price is configured", async () => {
    stubOverageEnv();
    vi.stubEnv("STRIPE_PRICE_TEXT_SEGMENT_OVERAGE", "");
    mocks.retrieve.mockResolvedValue({
      items: {
        data: [
          { id: "si_monthly", price: { id: "price_monthly" } },
          { id: "si_ai_old", price: { id: "price_ai_old" } },
        ],
      },
    });
    const { db, sets } = syncDb({ stripeSubscriptionId: "sub_m", recoveryHold: false });

    await syncPracticeSubscriptionQuantities({ db, practiceId: "practice-m" });

    expect(mocks.del).not.toHaveBeenCalled();
    expect(sets).toContainEqual(
      expect.objectContaining({ usageMetersAttachedAt: null }),
    );
  });

  it("resolves Stripe price IDs through trim-aware billing helpers", () => {
    const syncState = source.slice(
      source.indexOf("export async function syncPracticeSubscriptionQuantities"),
      source.length
    );

    expect(syncState).toContain('cloudCheckoutPriceIds("month", billingAccount)');
    expect(syncState).toContain(
      "stripePriceIdFromEnv(STRIPE_PRICE_CLOUD_LEGACY_ENV)"
    );
    expect(syncState).not.toContain(
      "process.env[STRIPE_PRICE_CLOUD_LOCATION_ENV]"
    );
    expect(syncState).not.toContain("process.env[STRIPE_PRICE_CLOUD_USER_ENV]");
    expect(syncState).not.toContain(
      "process.env[STRIPE_PRICE_CLOUD_LEGACY_ENV]"
    );
  });
});

describe("overage rollout for existing subscriptions", () => {
  it("does nothing on self-host or before every overage price is configured", async () => {
    await expect(syncSubscriptionsMissingOverage()).resolves.toEqual({
      attempted: 0,
      synced: 0,
    });
    vi.stubEnv("HOSTED_BILLING_ENABLED", "true");
    vi.stubEnv("STRIPE_PRICE_AI_ACTION_OVERAGE", "price_ai_action");
    await expect(syncSubscriptionsMissingOverage()).resolves.toEqual({
      attempted: 0,
      synced: 0,
    });
    expect(mocks.withSystem).not.toHaveBeenCalled();
    expect(mocks.retrieve).not.toHaveBeenCalled();
  });
});

