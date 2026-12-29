import { createHash } from "node:crypto";
import { and, eq, isNull, sql } from "drizzle-orm";
import {
  clients,
  emailSuppressions,
  invoices,
  patients,
  practices,
} from "@openpims/db";
import { db as systemDb, type Database } from "@openpims/db/client";
import { sendClientPaymentReceiptEmail } from "@/lib/email";
import { formatCurrency } from "@/lib/locale/format";
import { centsToMoney } from "@/lib/billing/invoice-balance";
import { billingEnforced } from "@/lib/billing/plans";
import { isPreviewPractice } from "@/lib/billing/preview";
import { rateLimit } from "@/lib/rate-limit";
import { lockPracticeForExternalSideEffects } from "@/lib/recovery-hold";
import { withSystem } from "@/lib/tenant-db";

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Staff can record any payment for any address, so receipts are limited like
 * our other emails, but well above what a busy clinic takes in a day.
 */
export const RECEIPT_LIMITS = {
  clientPerDay: 10,
  newPracticeFirstDay: 50,
  practicePerDay: 500,
} as const;

/**
 * Everything needed to email a pet owner a receipt after a payment lands —
 * gathered inside the recording transaction, delivered after commit so a
 * failed email never rolls back money state.
 */
export type ClientReceipt = {
  practiceId: string;
  practiceCreatedAt: Date | null;
  to: string;
  clientName: string;
  patientName?: string;
  practiceName: string;
  practicePhone?: string;
  currency: string;
  country: string;
  amountPaidCents: number;
  balanceRemainingCents: number;
};

/**
 * Load receipt context for an invoice payment. Returns null when there is
 * nothing to send: no email on file, an address that bounced or complained, a
 * clinic still in its preview, or a missing invoice chain.
 */
export async function loadClientReceipt(
  db: Database,
  invoiceId: string,
  amounts: { amountPaidCents: number; balanceRemainingCents: number }
): Promise<ClientReceipt | null> {
  const [row] = await db
    .select({
      clientEmail: clients.email,
      clientFirstName: clients.firstName,
      clientLastName: clients.lastName,
      patientName: patients.name,
      emailSuppressionReason: emailSuppressions.reason,
      practiceId: practices.id,
      practiceCreatedAt: practices.createdAt,
      practiceName: practices.name,
      practicePhone: practices.phone,
      currency: practices.currency,
      country: practices.country,
      billingStatus: practices.billingStatus,
      trialEndsAt: practices.trialEndsAt,
      stripeSubscriptionId: practices.stripeSubscriptionId,
      previewEndsAt: practices.previewEndsAt,
    })
    .from(invoices)
    .innerJoin(
      clients,
      and(
        eq(invoices.clientId, clients.id),
        eq(clients.practiceId, invoices.practiceId),
        isNull(clients.deletedAt)
      )
    )
    .innerJoin(
      practices,
      and(eq(invoices.practiceId, practices.id), isNull(practices.deletedAt))
    )
    .leftJoin(
      patients,
      and(
        eq(invoices.patientId, patients.id),
        eq(patients.clientId, invoices.clientId),
        eq(patients.practiceId, invoices.practiceId),
        isNull(patients.deletedAt)
      )
    )
    .leftJoin(
      emailSuppressions,
      and(
        eq(emailSuppressions.practiceId, invoices.practiceId),
        sql`${emailSuppressions.email} = lower(trim(${clients.email}))`,
        isNull(emailSuppressions.deletedAt)
      )
    )
    .where(and(eq(invoices.id, invoiceId), isNull(invoices.deletedAt)))
    .limit(1);

  if (!row?.clientEmail || row.emailSuppressionReason) return null;
  if (billingEnforced() && isPreviewPractice(row)) return null;

  return {
    practiceId: row.practiceId,
    practiceCreatedAt: row.practiceCreatedAt,
    to: row.clientEmail,
    clientName: [row.clientFirstName, row.clientLastName]
      .filter(Boolean)
      .join(" "),
    patientName: row.patientName ?? undefined,
    practiceName: row.practiceName,
    practicePhone: row.practicePhone ?? undefined,
    currency: row.currency ?? "usd",
    country: row.country ?? "US",
    amountPaidCents: amounts.amountPaidCents,
    balanceRemainingCents: Math.max(0, amounts.balanceRemainingCents),
  };
}

async function receiptWithinLimits(receipt: ClientReceipt): Promise<boolean> {
  const recipient = createHash("sha256")
    .update(receipt.to.trim().toLowerCase())
    .digest("hex");
  const isNew =
    receipt.practiceCreatedAt !== null &&
    Date.now() - receipt.practiceCreatedAt.getTime() < DAY_MS;
  const results = await Promise.all([
    rateLimit({
      key: `client-receipt:${receipt.practiceId}:to:${recipient}`,
      limit: RECEIPT_LIMITS.clientPerDay,
      windowMs: DAY_MS,
    }),
    rateLimit({
      key: `client-receipt:${receipt.practiceId}:day`,
      limit: isNew
        ? RECEIPT_LIMITS.newPracticeFirstDay
        : RECEIPT_LIMITS.practicePerDay,
      windowMs: DAY_MS,
    }),
  ]);
  return results.every((result) => result.success);
}

/** Send the receipt. Never throws — a lost email must not fail a payment. */
export async function deliverClientReceipt(
  receipt: ClientReceipt
): Promise<void> {
  try {
    await withSystem(systemDb, async (tx) => {
      const deliveryAllowed = await lockPracticeForExternalSideEffects(
        tx,
        receipt.practiceId
      );
      if (!deliveryAllowed) {
        console.warn(
          `[client-receipt] delivery paused by recovery hold practice=${receipt.practiceId}`
        );
        return;
      }
      if (!(await receiptWithinLimits(receipt))) {
        console.warn(
          `[client-receipt] daily limit reached practice=${receipt.practiceId}`
        );
        return;
      }
      const result = await sendClientPaymentReceiptEmail({
        to: receipt.to,
        clientName: receipt.clientName,
        patientName: receipt.patientName,
        amountPaid: formatCurrency(
          centsToMoney(receipt.amountPaidCents),
          receipt.currency,
          receipt.country
        ),
        balanceRemaining: formatCurrency(
          centsToMoney(receipt.balanceRemainingCents),
          receipt.currency,
          receipt.country
        ),
        fullyPaid: receipt.balanceRemainingCents <= 0,
        practiceName: receipt.practiceName,
        practicePhone: receipt.practicePhone,
      });
      if (!result.success) {
        console.error("[client-receipt] send failed:", result.error);
      }
    });
  } catch (err) {
    console.error("[client-receipt] send failed:", err);
  }
}
