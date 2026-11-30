import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createPortalRecoveryContext, loadPortalRecoveryContact, PORTAL_RECOVERY_CONTEXT_TTL_MS, verifyPortalRecoveryContext } from "../recovery";
import { verifyInvoicePaymentToken } from "@/lib/billing/invoice-payment-tokens";

afterEach(() => vi.unstubAllEnvs());
describe("clinic-only portal recovery context", () => {
  it("expires independently from the one-time access link and rejects altered clinic, expiry or signature", () => {
    vi.stubEnv("NEXTAUTH_SECRET", "synthetic-clinic-contact-test-secret-with-enough-entropy");
    const clinic = randomUUID(), now = new Date("2026-11-30T12:00:00Z"), context = createPortalRecoveryContext(clinic, now);
    expect(verifyPortalRecoveryContext(context, new Date(now.getTime() + 3600000))).toBe(clinic);
    expect(verifyPortalRecoveryContext(context, new Date(now.getTime() + PORTAL_RECOVERY_CONTEXT_TTL_MS))).toBeNull();
    expect(verifyPortalRecoveryContext(context.replace(clinic, randomUUID()), now)).toBeNull();
    const parts = context.split("."); parts[2] = String(Number(parts[2]) + 1);
    expect(verifyPortalRecoveryContext(parts.join("."), now)).toBeNull();
    parts[2] = context.split(".")[2]!; parts[3] = "A".repeat(43);
    expect(verifyPortalRecoveryContext(parts.join("."), now)).toBeNull();
    for (const bad of ["", clinic, "x".repeat(1000), [context], null]) expect(verifyPortalRecoveryContext(bad, now)).toBeNull();
    expect(verifyInvoicePaymentToken(context, { now })).toBeNull();
  });
  it("does not query records for malformed or expired context and returns only clinic contact", async () => {
    vi.stubEnv("NEXTAUTH_SECRET", "synthetic-clinic-contact-test-secret-with-enough-entropy");
    const now = new Date(), contact = { name: "Fictional Clinic", phone: "5555550100", email: "clinic@example.invalid" };
    const builder: any = { from: () => builder, where: () => builder, limit: async () => [contact] };
    const db = { select: vi.fn((_selection?: unknown) => builder) };
    expect(await loadPortalRecoveryContact(db as never, "malformed", now)).toBeNull(); expect(db.select).not.toHaveBeenCalled();
    expect(await loadPortalRecoveryContact(db as never, createPortalRecoveryContext(randomUUID(), now), now)).toEqual(contact);
    expect(Object.keys(db.select.mock.calls[0]![0]!)).toEqual(["name", "phone", "email"]);
  });
});
