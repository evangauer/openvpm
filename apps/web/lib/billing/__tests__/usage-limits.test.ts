import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { activePractice, createFakeTx, PRACTICE_ID } from "./usage-fakes";

vi.mock("@openpims/db/client", () => ({ db: {} }));
vi.mock("@/lib/tenant-db", () => ({ withSystem: vi.fn() }));
vi.mock("@/lib/alerts", () => ({ alertOps: vi.fn() }));

const {
  assertUsageAvailable,
  readTextingAvailability,
  readUsageAvailability,
  TEXTING_REQUIRES_PAID_INVOICE_MESSAGE,
  textingAvailabilityDecision,
  trialCapMessage,
  UsageCapReachedError,
} = await import("../usage-limits");

const NOW = new Date("2026-11-10T12:00:00Z");
const TRIAL_END = new Date("2026-11-17T05:00:00Z");

function trialPractice() {
  return activePractice({
    billingStatus: "trialing",
    trialEndsAt: TRIAL_END,
    usagePeriodStart: new Date("2026-11-03T05:00:00Z"),
    usagePeriodEnd: TRIAL_END,
  });
}

let fake: ReturnType<typeof createFakeTx>;

beforeEach(() => {
  vi.stubEnv("HOSTED_BILLING_ENABLED", "true");
  fake = createFakeTx();
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.clearAllMocks();
});

describe("trial caps", () => {
  it("never stops a self-hosted install", async () => {
    vi.stubEnv("HOSTED_BILLING_ENABLED", "");
    await expect(
      readUsageAvailability(fake.tx as never, PRACTICE_ID, "ai_action"),
    ).resolves.toMatchObject({ allowed: true, cap: null });
    expect(fake.select).not.toHaveBeenCalled();
  });

  it("never stops a paid subscription (overage is billed instead)", async () => {
    fake.selectResults.push([activePractice()]);
    await expect(
      readUsageAvailability(fake.tx as never, PRACTICE_ID, "ai_action", { now: NOW }),
    ).resolves.toMatchObject({ allowed: true, cap: null });
    // No usage query: there is nothing to cap.
    expect(fake.select).toHaveBeenCalledTimes(1);
  });

  it("allows trial AI actions up to 100, then stops with a clear message", async () => {
    fake.selectResults.push([trialPractice()], [{ total: 99 }]);
    await expect(
      readUsageAvailability(fake.tx as never, PRACTICE_ID, "ai_action", { now: NOW }),
    ).resolves.toMatchObject({ allowed: true, used: 99, cap: 100 });

    fake.selectResults.push(
      [trialPractice()],
      [{ total: 100 }],
      [{ timezone: "America/New_York" }],
    );
    const error = await assertUsageAvailable(fake.tx as never, PRACTICE_ID, "ai_action", {
      now: NOW,
    }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(UsageCapReachedError);
    expect((error as Error).message).toBe(
      "Your free trial includes 100 AI actions, and all of them have been used. More AI actions are available when your paid plan starts on November 17, 2026.",
    );
  });

  it("stops trial Scribe at 300 minutes", async () => {
    fake.selectResults.push([trialPractice()], [{ total: 300 }], [{ timezone: "UTC" }]);
    await expect(
      readUsageAvailability(fake.tx as never, PRACTICE_ID, "scribe_minute", { now: NOW }),
    ).resolves.toMatchObject({ allowed: false, cap: 300 });
  });

  it("words the texting cap as waiting for the first paid invoice", () => {
    expect(trialCapMessage("text_segment", TRIAL_END)).toBe(
      TEXTING_REQUIRES_PAID_INVOICE_MESSAGE,
    );
  });
});

describe("texting gate", () => {
  it("opens with the first paid invoice, an active subscription, or a custom plan", () => {
    const base = { tier: "cloud", billingStatus: "trialing", firstPaidInvoiceRecorded: false };
    expect(textingAvailabilityDecision(base, true)).toEqual({
      allowed: false,
      message: TEXTING_REQUIRES_PAID_INVOICE_MESSAGE,
    });
    expect(textingAvailabilityDecision({ ...base, firstPaidInvoiceRecorded: true }, true).allowed).toBe(true);
    expect(textingAvailabilityDecision({ ...base, billingStatus: "active" }, true).allowed).toBe(true);
    expect(textingAvailabilityDecision({ ...base, tier: "enterprise" }, true).allowed).toBe(true);
    // A subscription whose first invoice failed has not paid yet.
    expect(textingAvailabilityDecision({ ...base, billingStatus: "past_due" }, true).allowed).toBe(false);
  });

  it("is always open on self-host", async () => {
    expect(
      textingAvailabilityDecision(
        { tier: "free", billingStatus: "none", firstPaidInvoiceRecorded: false },
        false,
      ).allowed,
    ).toBe(true);
    vi.stubEnv("HOSTED_BILLING_ENABLED", "");
    await expect(readTextingAvailability(fake.tx as never, PRACTICE_ID)).resolves.toEqual({
      allowed: true,
      message: null,
    });
    expect(fake.select).not.toHaveBeenCalled();
  });

  it("reads the first paid invoice from Stripe-verified milestones", async () => {
    fake.selectResults.push([
      { tier: "cloud", billingStatus: "trialing", paidAt: new Date("2026-11-01T00:00:00Z") },
    ]);
    await expect(readTextingAvailability(fake.tx as never, PRACTICE_ID)).resolves.toEqual({
      allowed: true,
      message: null,
    });
  });
});
