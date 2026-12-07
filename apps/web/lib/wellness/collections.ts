import { formatDateInputForTimeZone } from "@/lib/date-input";
import { and, eq, inArray, isNull, lte, sql } from "drizzle-orm";
import type Stripe from "stripe";
import type { Database } from "@openpims/db/client";
import {
  wellnessCollections as collections,
  wellnessPaymentAuthorizations as auths,
  wellnessEnrollments as enrollments,
  invoices,
  payments,
  practices,
  practicePaymentAccounts,
  clients,
  wellnessPlans,
  invoiceAdjustments,
} from "@openpims/db";
import {
  stripeConnectApplicationFeeAmount,
  isChargeableStripeConnectAccount,
} from "@/lib/billing/payment-accounts";
import { stripe } from "@/lib/stripe";
import { withSystem } from "@/lib/tenant-db";
import {
  centsToMoney,
  invoiceBalanceCents,
  moneyToCents,
} from "@/lib/billing/invoice-balance";
import {
  COLLECTION_BATCH_SIZE,
  canReplayCreate,
  collectionStatus,
} from "./collection-policy";
import { wellnessPaymentsEnabled } from "./authorizations";

// One durable work item per invoice, committed with invoice creation. Never
// enqueue older manual invoices when a customer later opts in.
export async function enqueueWellnessCollection(
  db: Database,
  input: {
    practiceId: string;
    enrollmentId: string;
    clientId: string;
    invoiceId: string;
    amountCents: number;
    currency: string;
    interval: string;
    billingDate: string;
    timezone: string;
  },
) {
  if (!wellnessPaymentsEnabled() || input.amountCents <= 0) return;
  const [auth] = await db
    .select()
    .from(auths)
    .where(
      and(
        eq(auths.practiceId, input.practiceId),
        eq(auths.clientId, input.clientId),
        eq(auths.enrollmentId, input.enrollmentId),
        eq(auths.state, "active"),
      ),
    )
    .for("share");
  if (!auth?.customerId || !auth.paymentMethodId) return;
  // Opt-in never sweeps historical periods into automatic collection.
  if (
    input.billingDate <
    formatDateInputForTimeZone(auth.consentedAt, input.timezone)
  )
    return;
  if (
    auth.consentAmountCents !== input.amountCents ||
    auth.currency !== input.currency ||
    auth.interval !== input.interval
  ) {
    await db
      .update(auths)
      .set({ state: "revoked", revokedAt: new Date() })
      .where(
        and(eq(auths.id, auth.id), eq(auths.practiceId, input.practiceId)),
      );
    return;
  }
  await db
    .insert(collections)
    .values({
      ...input,
      applicationFeeCents:
        stripeConnectApplicationFeeAmount(input.amountCents) ?? 0,
      authorizationId: auth.id,
      accountId: auth.accountId,
      customerId: auth.customerId,
      paymentMethodId: auth.paymentMethodId,
    })
    .onConflictDoNothing({ target: collections.invoiceId });
}

/** Fresh provider retrieval, never event-payload state: retries/reordering are safe. */
export async function reconcileWellnessCollection(
  db: Database,
  id: string,
  accountId?: string,
) {
  if (!stripe) throw new Error("Stripe unavailable");
  const [identity] = await db
    .select()
    .from(collections)
    .where(
      and(
        eq(collections.id, id),
        ...(accountId ? [eq(collections.accountId, accountId)] : []),
      ),
    );
  if (!identity) return;
  const [practice] = await db
    .select()
    .from(practices)
    .where(eq(practices.id, identity.practiceId))
    .for("share");
  // Never do provider work during disaster recovery or for a deleted practice.
  if (!practice || practice.deletedAt || practice.recoveryHold) return;
  const [enrollment] = await db
    .select()
    .from(enrollments)
    .where(
      and(
        eq(enrollments.id, identity.enrollmentId),
        eq(enrollments.practiceId, identity.practiceId),
        eq(enrollments.clientId, identity.clientId),
      ),
    )
    .for("update");
  const [invoice] = await db
    .select()
    .from(invoices)
    .where(
      and(
        eq(invoices.id, identity.invoiceId),
        eq(invoices.practiceId, identity.practiceId),
        eq(invoices.clientId, identity.clientId),
      ),
    )
    .for("update");
  const [work] = await db
    .select()
    .from(collections)
    .where(
      and(
        eq(collections.id, id),
        eq(collections.practiceId, identity.practiceId),
      ),
    )
    .for("update");
  if (!work || ["succeeded", "cancelled"].includes(work.state)) return;
  const update = async (values: Partial<typeof collections.$inferInsert>) => {
    await db
      .update(collections)
      .set({ nextAttemptAt: new Date(Date.now() + 5 * 60_000), ...values })
      .where(
        and(
          eq(collections.id, id),
          eq(collections.practiceId, work.practiceId),
        ),
      );
  };
  const [auth] = await db
    .select()
    .from(auths)
    .where(
      and(
        eq(auths.id, work.authorizationId),
        eq(auths.practiceId, work.practiceId),
        eq(auths.clientId, work.clientId),
        eq(auths.enrollmentId, work.enrollmentId),
      ),
    );
  const [account] = await db
    .select()
    .from(practicePaymentAccounts)
    .where(
      and(
        eq(practicePaymentAccounts.practiceId, work.practiceId),
        eq(practicePaymentAccounts.stripeAccountId, work.accountId),
        eq(practicePaymentAccounts.provider, "stripe_connect"),
        isNull(practicePaymentAccounts.deletedAt),
      ),
    );
  const [client] = await db
    .select({ id: clients.id })
    .from(clients)
    .where(
      and(
        eq(clients.id, work.clientId),
        eq(clients.practiceId, work.practiceId),
        isNull(clients.deletedAt),
      ),
    );
  const [plan] = enrollment
    ? await db
        .select()
        .from(wellnessPlans)
        .where(
          and(
            eq(wellnessPlans.id, enrollment.planId),
            eq(wellnessPlans.practiceId, work.practiceId),
            eq(wellnessPlans.active, true),
            isNull(wellnessPlans.deletedAt),
          ),
        )
    : [];
  const valid =
    wellnessPaymentsEnabled() &&
    enrollment?.status === "active" &&
    !enrollment.deletedAt &&
    client &&
    plan &&
    auth?.state === "active" &&
    isChargeableStripeConnectAccount(account ?? null) &&
    invoice &&
    !invoice.deletedAt &&
    !invoice.isEstimate &&
    ["sent", "overdue"].includes(invoice.status) &&
    work.state !== "cancel_requested";
  if (
    valid &&
    invoice.dueDate &&
    invoice.dueDate > formatDateInputForTimeZone(new Date(), practice.timezone)
  ) {
    await update({ nextAttemptAt: new Date(Date.now() + 3600_000) });
    return;
  }
  const options = {
    stripeAccount: work.accountId,
    timeout: 10000,
    maxNetworkRetries: 0,
  };
  if (!work.startedAt) return; // Only the separately committed worker claim may start a request.
  if (!work.paymentIntentId) {
    if (!valid) {
      await update({ state: "cancelled" });
      return;
    }
    if (!canReplayCreate(work.startedAt)) {
      await update({ state: "review_required" });
      return;
    }
    // Never confirm on creation: if this DB write rolls back, even an expired
    // create key cannot have charged the customer. Still fail closed after 23h.
    const intent = await stripe.paymentIntents.create(
      {
        amount: work.amountCents,
        currency: work.currency,
        customer: work.customerId,
        payment_method: work.paymentMethodId,
        capture_method: "manual",
        ...(work.applicationFeeCents > 0
          ? { application_fee_amount: work.applicationFeeCents }
          : {}),
        allowed_payment_method_types: ["card"],
        metadata: { source: "wellness_collection", collectionId: work.id },
      },
      { ...options, idempotencyKey: `wellness:create:${work.id}` },
    );
    await update({
      paymentIntentId: intent.id,
      state: "pending",
      nextAttemptAt: new Date(),
    });
    return; // Commit identity BEFORE confirmation.
  }
  let intent = await stripe.paymentIntents.retrieve(
    work.paymentIntentId,
    {},
    options,
  );
  if (!matchesCollectionIntent(work, intent)) {
    await update({ state: "review_required" });
    return;
  }
  // A succeeded payment must be accounted for even if the customer opted out
  // after confirmation. Opt-out never purports to reverse submitted money.
  if (!valid && intent.status !== "succeeded" && intent.status !== "canceled") {
    intent = await stripe.paymentIntents.cancel(
      intent.id,
      {},
      { ...options, idempotencyKey: `wellness:cancel:${work.id}` },
    );
  }
  if (valid && intent.status === "requires_confirmation") {
    try {
      intent = await stripe.paymentIntents.confirm(
        intent.id,
        { off_session: true },
        { ...options, idempotencyKey: `wellness:confirm:${work.id}` },
      );
    } catch (error) {
      // A declined card often throws with an updated intent. Retrieve it, never
      // trust an embedded error or classify an unknown network outcome as failed.
      if ((error as Stripe.errors.StripeError).type !== "StripeCardError")
        throw error;
      intent = await stripe.paymentIntents.retrieve(intent.id, {}, options);
    }
  }
  if (valid && intent.status === "requires_capture") {
    intent = await stripe.paymentIntents.capture(
      intent.id,
      {},
      { ...options, idempotencyKey: `wellness:capture:${work.id}` },
    );
  }
  if (intent.status === "succeeded") {
    if (!invoice || invoice.deletedAt) {
      await update({ state: "review_required" });
      return;
    }
    const externalId = `stripe:connect:${work.accountId}:intent:${intent.id}`;
    const [existing] = await db
      .select()
      .from(payments)
      .where(eq(payments.externalId, externalId));
    if (!existing) {
      const adjustments = await db
        .select()
        .from(invoiceAdjustments)
        .where(
          and(
            eq(invoiceAdjustments.invoiceId, invoice.id),
            isNull(invoiceAdjustments.deletedAt),
          ),
        );
      const adjusted = adjustments.reduce(
        (n, r) => n + moneyToCents(r.amount),
        0,
      );
      if (
        intent.amount_received !== work.amountCents ||
        intent.amount_received > invoiceBalanceCents(invoice, adjusted)
      ) {
        await update({ state: "review_required" });
        return;
      }
      // Release reservation and record the payment atomically under invoice lock.
      await update({ state: "succeeded" });
      await db.insert(payments).values({
        invoiceId: invoice.id,
        amount: centsToMoney(intent.amount_received),
        method: "online",
        externalId,
        notes: "Wellness automatic card payment",
      });
      const paid = moneyToCents(invoice.paidAmount) + intent.amount_received;
      await db
        .update(invoices)
        .set({
          paidAmount: centsToMoney(paid),
          status:
            paid + adjusted >= moneyToCents(invoice.total)
              ? "paid"
              : invoice.status,
        })
        .where(
          and(
            eq(invoices.id, invoice.id),
            eq(invoices.practiceId, work.practiceId),
          ),
        );
    }
  }
  await update({ state: collectionStatus(intent) });
}

export function matchesCollectionIntent(
  work: Pick<
    typeof collections.$inferSelect,
    "id" | "amountCents" | "currency" | "customerId"
  >,
  intent: Stripe.PaymentIntent,
) {
  return (
    intent.metadata.collectionId === work.id &&
    intent.metadata.source === "wellness_collection" &&
    intent.amount === work.amountCents &&
    intent.currency === work.currency &&
    intent.customer === work.customerId &&
    intent.capture_method === "manual"
  );
}

/** Bounded queue; no network while claiming, and no lease relies on a live process. */
export async function runWellnessCollections(db: Database) {
  const batch = await withSystem(db, async (tx) => {
    const rows = await tx
      .select({ id: collections.id })
      .from(collections)
      .innerJoin(
        practices,
        and(
          eq(practices.id, collections.practiceId),
          isNull(practices.deletedAt),
          eq(practices.recoveryHold, false),
        ),
      )
      .where(
        and(
          inArray(collections.state, [
            "queued",
            "pending",
            "authentication_required",
            "failed",
            "cancel_requested",
          ]),
          lte(collections.nextAttemptAt, new Date()),
        ),
      )
      .orderBy(collections.nextAttemptAt)
      .limit(COLLECTION_BATCH_SIZE)
      .for("update", { of: collections, skipLocked: true });
    for (const row of rows)
      await tx
        .update(collections)
        .set({
          startedAt: sql`coalesce(${collections.startedAt}, now())`,
          nextAttemptAt: new Date(Date.now() + 60_000),
        })
        .where(eq(collections.id, row.id));
    return rows;
  });
  let errors = 0;
  const deadline = Date.now() + 200_000;
  let processed = 0;
  for (const row of batch) {
    if (Date.now() >= deadline) break;
    processed++;
    try {
      await withSystem(db, (tx) => reconcileWellnessCollection(tx, row.id));
    } catch {
      errors++;
    } // Do not log provider payloads, keys or card details.
  }
  return { processed, errors, batchLimit: COLLECTION_BATCH_SIZE };
}
