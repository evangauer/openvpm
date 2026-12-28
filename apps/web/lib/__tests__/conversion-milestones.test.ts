import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  withSystem: vi.fn(
    async (database: unknown, fn: (tx: unknown) => Promise<unknown>) =>
      fn(database),
  ),
}));

vi.mock("@/lib/tenant-db", () => ({ withSystem: mocks.withSystem }));

const {
  projectActivationMilestone,
  recordActivationAfterClientCreated,
  reconcileConversionMilestones,
  upsertPracticeConversionMilestone,
} = await import("@/lib/conversion-milestones");

afterEach(() => {
  vi.clearAllMocks();
});

function insertDb(returned: unknown[] = [{ practiceId: "practice-1" }]) {
  const returning = vi.fn(async () => returned);
  const onConflictDoUpdate = vi.fn((_input: unknown) => ({ returning }));
  const values = vi.fn(() => ({ onConflictDoUpdate }));
  return {
    db: { insert: vi.fn(() => ({ values })) },
    values,
    onConflictDoUpdate,
  };
}

describe("canonical conversion milestones", () => {
  it("upserts exact evidence while preserving first observation time", async () => {
    const { db, values, onConflictDoUpdate } = insertDb();
    const occurredAt = new Date("2026-08-02T03:04:05.000Z");

    await expect(
      upsertPracticeConversionMilestone(db as never, {
        practiceId: "00000000-0000-0000-0000-000000000001",
        milestone: "first_positive_payment",
        occurredAt,
        evidenceSource: "stripe_webhook",
        evidenceKey: "stripe:evt_paid",
        amountCents: 7900,
        currency: "usd",
      }),
    ).resolves.toBe(true);

    expect(values).toHaveBeenCalledWith({
      practiceId: "00000000-0000-0000-0000-000000000001",
      milestone: "first_positive_payment",
      occurredAt,
      evidenceSource: "stripe_webhook",
      evidenceKey: "stripe:evt_paid",
      amountCents: 7900,
      currency: "usd",
    });
    const update = onConflictDoUpdate.mock.calls[0]![0] as {
      set: Record<string, unknown>;
      setWhere: unknown;
    };
    expect(update.set).not.toHaveProperty("observedAt");
    expect(update.setWhere).toBeTruthy();
  });

  it("reports a change only when the scoped projection writes evidence", async () => {
    const practiceId = "00000000-0000-0000-0000-000000000001";
    const execute = vi.fn().mockResolvedValueOnce([]).mockResolvedValueOnce([{ practiceId }]);
    const db = { execute } as never;
    expect(await projectActivationMilestone(db, practiceId)).toBe(false);
    expect(await projectActivationMilestone(db, practiceId)).toBe(true);
  });

  it("never makes a committed product action fail on projection telemetry", async () => {
    const error = new Error("database unavailable");
    const consoleError = vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);
    const db = { execute: vi.fn(async () => Promise.reject(error)) };

    await expect(
      recordActivationAfterClientCreated(
        db as never,
        "00000000-0000-0000-0000-000000000001",
        "clients.create",
      ),
    ).resolves.toBe(false);
    expect(consoleError).toHaveBeenCalledWith(
      "[clients.create] activation milestone projection failed:",
      error,
    );
    consoleError.mockRestore();
  });

  it("reconciles all four stages from local evidence only", async () => {
    const execute = vi
      .fn()
      .mockResolvedValueOnce([{ practiceId: "registration" }])
      .mockResolvedValueOnce([{ practiceId: "activation" }])
      .mockResolvedValueOnce([{ practiceId: "payment-method" }])
      .mockResolvedValueOnce([{ practiceId: "positive-payment" }]);

    await expect(
      reconcileConversionMilestones({ execute } as never),
    ).resolves.toEqual({
      registrationsRepaired: 1,
      activationsRepaired: 1,
      paymentMethodsRepaired: 1,
      positivePaymentsRepaired: 1,
    });
    expect(execute).toHaveBeenCalledTimes(4);

    const source = readFileSync("lib/conversion-milestones.ts", "utf8");
    expect(source).toContain("from stripe_events se");
    expect(source).not.toContain("stripe.subscriptions");
    expect(source).not.toContain("from funnel_events");
    expect(source).not.toContain("billing_status = 'active'");
    expect(source).not.toContain("practices.updated_at");
  });
});
