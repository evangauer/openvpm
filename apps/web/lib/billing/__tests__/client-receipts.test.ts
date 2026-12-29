import { afterEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  sendClientPaymentReceiptEmail: vi.fn(async () => ({ success: true })),
  lockPracticeForExternalSideEffects: vi.fn(async () => true),
  rateLimit: vi.fn(async (_options: { key: string; limit: number }) => ({
    success: true,
  })),
  withSystem: vi.fn(async (_db: unknown, fn: (tx: unknown) => unknown) =>
    fn({}),
  ),
}));

vi.mock("@openpims/db/client", () => ({ db: {} }));

vi.mock("@/lib/tenant-db", () => ({
  withSystem: mocks.withSystem,
}));

vi.mock("@/lib/recovery-hold", () => ({
  lockPracticeForExternalSideEffects:
    mocks.lockPracticeForExternalSideEffects,
}));

vi.mock("@/lib/rate-limit", () => ({ rateLimit: mocks.rateLimit }));

vi.mock("@/lib/email", () => ({
  sendClientPaymentReceiptEmail: mocks.sendClientPaymentReceiptEmail,
}));

const { deliverClientReceipt, loadClientReceipt, RECEIPT_LIMITS } =
  await import("../client-receipts");

const RECEIPT_ROW = {
  clientEmail: "jane@example.com",
  clientFirstName: "Jane",
  clientLastName: "Client",
  emailSuppressionReason: null,
  patientName: "Biscuit",
  practiceId: "practice-1",
  practiceCreatedAt: new Date("2025-01-01T00:00:00Z"),
  practiceName: "Neighborhood Veterinary",
  practicePhone: "(555) 867-5309",
  currency: "usd",
  country: "US",
  billingStatus: "active",
  trialEndsAt: null,
  stripeSubscriptionId: "sub_test",
  previewEndsAt: null,
};

function dbWithRow(row: unknown) {
  const builder = {
    from: vi.fn(() => builder),
    innerJoin: vi.fn(() => builder),
    leftJoin: vi.fn(() => builder),
    where: vi.fn(() => builder),
    limit: vi.fn(async () => (row ? [row] : [])),
  };
  return { select: vi.fn(() => builder) } as never;
}

afterEach(() => {
  vi.clearAllMocks();
  vi.unstubAllEnvs();
  mocks.rateLimit.mockResolvedValue({ success: true });
  mocks.sendClientPaymentReceiptEmail.mockResolvedValue({ success: true });
  mocks.lockPracticeForExternalSideEffects.mockResolvedValue(true);
});

describe("loadClientReceipt", () => {
  it("assembles the receipt context and clamps negative balances", async () => {
    const receipt = await loadClientReceipt(
      dbWithRow(RECEIPT_ROW),
      "invoice-1",
      { amountPaidCents: 12500, balanceRemainingCents: -3 }
    );

    expect(receipt).toEqual({
      practiceId: "practice-1",
      practiceCreatedAt: RECEIPT_ROW.practiceCreatedAt,
      to: "jane@example.com",
      clientName: "Jane Client",
      patientName: "Biscuit",
      practiceName: "Neighborhood Veterinary",
      practicePhone: "(555) 867-5309",
      currency: "usd",
      country: "US",
      amountPaidCents: 12500,
      balanceRemainingCents: 0,
    });
  });

  it("returns null when the client has no email on file", async () => {
    await expect(
      loadClientReceipt(
        dbWithRow({ clientEmail: null, clientFirstName: "Jane" }),
        "invoice-1",
        { amountPaidCents: 100, balanceRemainingCents: 0 }
      )
    ).resolves.toBeNull();
    await expect(
      loadClientReceipt(dbWithRow(null), "invoice-1", {
        amountPaidCents: 100,
        balanceRemainingCents: 0,
      })
    ).resolves.toBeNull();
  });

  it("returns null for an address that bounced or complained", async () => {
    await expect(
      loadClientReceipt(
        dbWithRow({ ...RECEIPT_ROW, emailSuppressionReason: "complaint" }),
        "invoice-1",
        { amountPaidCents: 100, balanceRemainingCents: 0 }
      )
    ).resolves.toBeNull();
  });

  it("returns null while a hosted clinic is still in its preview", async () => {
    const preview = {
      ...RECEIPT_ROW,
      billingStatus: "none",
      stripeSubscriptionId: null,
      previewEndsAt: new Date("2026-01-01T00:00:00Z"),
    };
    const load = () =>
      loadClientReceipt(dbWithRow(preview), "invoice-1", {
        amountPaidCents: 100,
        balanceRemainingCents: 0,
      });

    vi.stubEnv("HOSTED_BILLING_ENABLED", "true");
    await expect(load()).resolves.toBeNull();
    vi.stubEnv("HOSTED_BILLING_ENABLED", "false");
    await expect(load()).resolves.toMatchObject({ to: "jane@example.com" });
  });
});

describe("deliverClientReceipt", () => {
  const receipt = {
    practiceId: "practice-1",
    practiceCreatedAt: new Date("2025-01-01T00:00:00Z"),
    to: "jane@example.com",
    clientName: "Jane Client",
    patientName: "Biscuit",
    practiceName: "Neighborhood Veterinary",
    practicePhone: undefined,
    currency: "usd",
    country: "US",
    amountPaidCents: 12500,
    balanceRemainingCents: 2500,
  };

  it("formats amounts in the practice currency and flags partial payments", async () => {
    await deliverClientReceipt(receipt);

    expect(mocks.sendClientPaymentReceiptEmail).toHaveBeenCalledWith(
      expect.objectContaining({
        to: "jane@example.com",
        amountPaid: "$125.00",
        balanceRemaining: "$25.00",
        fullyPaid: false,
        practiceName: "Neighborhood Veterinary",
      })
    );
  });

  it("marks a zero balance as fully paid", async () => {
    await deliverClientReceipt({ ...receipt, balanceRemainingCents: 0 });

    expect(mocks.sendClientPaymentReceiptEmail).toHaveBeenCalledWith(
      expect.objectContaining({ fullyPaid: true })
    );
  });

  it("does not call the email provider while the practice is held", async () => {
    const warning = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    mocks.lockPracticeForExternalSideEffects.mockResolvedValueOnce(false);

    await expect(deliverClientReceipt(receipt)).resolves.toBeUndefined();

    expect(mocks.sendClientPaymentReceiptEmail).not.toHaveBeenCalled();
    expect(mocks.lockPracticeForExternalSideEffects).toHaveBeenCalledWith(
      {},
      "practice-1",
    );
    warning.mockRestore();
  });

  it("stops once a client or the clinic has had enough for the day", async () => {
    const warning = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    mocks.rateLimit.mockResolvedValueOnce({ success: false });

    await expect(deliverClientReceipt(receipt)).resolves.toBeUndefined();

    expect(mocks.sendClientPaymentReceiptEmail).not.toHaveBeenCalled();
    const [toClient, forClinic] = mocks.rateLimit.mock.calls.map(
      ([options]) => options,
    );
    expect(toClient).toMatchObject({ limit: RECEIPT_LIMITS.clientPerDay });
    expect(toClient!.key).not.toContain("jane@example.com");
    expect(forClinic).toMatchObject({ limit: RECEIPT_LIMITS.practicePerDay });

    await deliverClientReceipt({ ...receipt, practiceCreatedAt: new Date() });
    expect(mocks.rateLimit).toHaveBeenLastCalledWith(
      expect.objectContaining({ limit: RECEIPT_LIMITS.newPracticeFirstDay }),
    );
    warning.mockRestore();
  });

  it("never throws when sending fails", async () => {
    const errorSpy = vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);
    mocks.sendClientPaymentReceiptEmail.mockRejectedValueOnce(
      new Error("smtp down")
    );

    await expect(deliverClientReceipt(receipt)).resolves.toBeUndefined();
    expect(errorSpy).toHaveBeenCalled();
    errorSpy.mockRestore();
  });
});
