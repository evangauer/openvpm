import { and, eq, isNull, ne } from "drizzle-orm";
import { TRPCError } from "@trpc/server";
import type { Database } from "@openpims/db/client";
import {
  wellnessPaymentAuthorizations as auths,
  wellnessEnrollments as enrollments,
  wellnessPlans,
  practices,
  clients,
  practicePaymentAccounts,
} from "@openpims/db";
import { stripe } from "@/lib/stripe";
import { calculateInvoiceTaxTotals } from "@/lib/billing/invoice-tax";
import { moneyToCents } from "@/lib/billing/invoice-balance";
import { supportsInvoiceCardCurrency } from "@/lib/billing/invoice-card-currency";
import { wellnessConsent } from "./collection-policy";

export function wellnessPaymentsEnabled() {
  return process.env.WELLNESS_AUTOPAY_ENABLED === "true";
}
export async function enrollmentTerms(
  db: Database,
  practiceId: string,
  clientId: string,
  enrollmentId: string,
) {
  const [row] = await db
    .select({
      enrollment: enrollments,
      plan: wellnessPlans,
      practice: practices,
      account: practicePaymentAccounts,
    })
    .from(enrollments)
    .innerJoin(
      wellnessPlans,
      and(
        eq(wellnessPlans.id, enrollments.planId),
        eq(wellnessPlans.practiceId, practiceId),
        isNull(wellnessPlans.deletedAt),
        eq(wellnessPlans.active, true),
      ),
    )
    .innerJoin(
      practices,
      and(
        eq(practices.id, practiceId),
        isNull(practices.deletedAt),
        eq(practices.recoveryHold, false),
      ),
    )
    .innerJoin(
      clients,
      and(
        eq(clients.id, clientId),
        eq(clients.practiceId, practiceId),
        isNull(clients.deletedAt),
      ),
    )
    .innerJoin(
      practicePaymentAccounts,
      and(
        eq(practicePaymentAccounts.practiceId, practiceId),
        eq(practicePaymentAccounts.provider, "stripe_connect"),
        isNull(practicePaymentAccounts.deletedAt),
        eq(practicePaymentAccounts.chargesEnabled, true),
        eq(practicePaymentAccounts.payoutsEnabled, true),
        eq(practicePaymentAccounts.onboardingStatus, "active"),
      ),
    )
    .where(
      and(
        eq(enrollments.id, enrollmentId),
        eq(enrollments.practiceId, practiceId),
        eq(enrollments.clientId, clientId),
        eq(enrollments.status, "active"),
        isNull(enrollments.deletedAt),
      ),
    )
    .limit(1);
  if (!row || !supportsInvoiceCardCurrency(row.practice.currency))
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: "Automatic card payments are unavailable for this enrollment.",
    });
  const amount = calculateInvoiceTaxTotals(
    [{ lineTotalCents: moneyToCents(row.plan.price), taxable: true }],
    row.practice.taxRatePercent ?? "8.00",
  ).totalCents;
  return {
    ...row,
    amount,
    consent: wellnessConsent(
      row.plan.name,
      amount,
      row.practice.currency,
      row.plan.billingInterval,
    ),
  };
}

export async function startWellnessSetup(
  db: Database,
  input: {
    practiceId: string;
    clientId: string;
    enrollmentId: string;
    consent: string;
  },
) {
  if (
    !wellnessPaymentsEnabled() ||
    !stripe ||
    !process.env.STRIPE_CONNECT_WEBHOOK_SECRET
  )
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: "Automatic payments are not enabled.",
    });
  // Same lock order as invoice generation / collection / cancellation.
  await db
    .select({ id: enrollments.id })
    .from(enrollments)
    .where(
      and(
        eq(enrollments.id, input.enrollmentId),
        eq(enrollments.practiceId, input.practiceId),
        eq(enrollments.clientId, input.clientId),
      ),
    )
    .for("update");
  const terms = await enrollmentTerms(
    db,
    input.practiceId,
    input.clientId,
    input.enrollmentId,
  );
  if (terms.consent !== input.consent)
    throw new TRPCError({
      code: "CONFLICT",
      message: "Plan terms changed. Refresh and review them again.",
    });
  const [existing] = await db
    .select()
    .from(auths)
    .where(
      and(
        eq(auths.enrollmentId, input.enrollmentId),
        eq(auths.practiceId, input.practiceId),
        ne(auths.state, "revoked"),
      ),
    );
  if (existing)
    throw new TRPCError({
      code: "CONFLICT",
      message:
        "Turn off the existing authorization before starting a new setup.",
    });
  const [auth] = await db
    .insert(auths)
    .values({
      practiceId: input.practiceId,
      clientId: input.clientId,
      enrollmentId: input.enrollmentId,
      accountId: terms.account.stripeAccountId,
      consent: terms.consent,
      consentAmountCents: terms.amount,
      currency: terms.practice.currency,
      interval: terms.plan.billingInterval,
    })
    .returning();
  const options = { stripeAccount: auth!.accountId };
  const customer = await stripe.customers.create(
    { metadata: { wellnessAuthorizationId: auth!.id } },
    { ...options, idempotencyKey: `wellness:customer:${auth!.id}` },
  );
  const origin = new URL(process.env.NEXTAUTH_URL!).origin;
  const session = await stripe.checkout.sessions.create(
    {
      mode: "setup",
      customer: customer.id,
      currency: terms.practice.currency,
      integration_identifier: "openvpm_wellness_qwmzntka",
      metadata: { source: "wellness_setup", authorizationId: auth!.id },
      setup_intent_data: {
        metadata: { source: "wellness_setup", authorizationId: auth!.id },
      },
      custom_text: { submit: { message: terms.consent } },
      success_url: `${origin}/portal/wellness`,
      cancel_url: `${origin}/portal/wellness`,
    },
    { ...options, idempotencyKey: `wellness:setup:${auth!.id}` },
  );
  await db
    .update(auths)
    .set({ customerId: customer.id, sessionId: session.id })
    .where(eq(auths.id, auth!.id));
  return { url: session.url };
}

export async function revokeWellnessSetup(
  db: Database,
  practiceId: string,
  enrollmentId: string,
  clientId?: string,
) {
  const [enrollment] = await db
    .select()
    .from(enrollments)
    .where(
      and(
        eq(enrollments.id, enrollmentId),
        eq(enrollments.practiceId, practiceId),
        ...(clientId ? [eq(enrollments.clientId, clientId)] : []),
      ),
    )
    .for("update");
  if (!enrollment) throw new TRPCError({ code: "NOT_FOUND" });
  await db
    .update(auths)
    .set({ state: "revoked", revokedAt: new Date() })
    .where(
      and(
        eq(auths.practiceId, practiceId),
        eq(auths.enrollmentId, enrollmentId),
        ne(auths.state, "revoked"),
      ),
    );
}

export async function reconcileWellnessSetup(
  db: Database,
  accountId: string,
  authorizationId: string,
  eventSessionId?: string,
) {
  if (!stripe) throw new Error("Stripe unavailable");
  const [auth] = await db
    .select()
    .from(auths)
    .where(and(eq(auths.id, authorizationId), eq(auths.accountId, accountId)));
  if (!auth || auth.state !== "pending" || !auth.sessionId) return;
  if (eventSessionId !== undefined && auth.sessionId !== eventSessionId) return;
  await db
    .select()
    .from(enrollments)
    .where(
      and(
        eq(enrollments.id, auth.enrollmentId),
        eq(enrollments.practiceId, auth.practiceId),
      ),
    )
    .for("update");
  const terms = await enrollmentTerms(
    db,
    auth.practiceId,
    auth.clientId,
    auth.enrollmentId,
  );
  if (
    terms.account.stripeAccountId !== accountId ||
    terms.consent !== auth.consent
  )
    return;
  const session = await stripe.checkout.sessions.retrieve(
    auth.sessionId,
    { expand: ["setup_intent.payment_method"] },
    { stripeAccount: accountId },
  );
  const setup = session.setup_intent;
  if (
    session.id !== auth.sessionId ||
    session.status !== "complete" ||
    session.customer !== auth.customerId ||
    !setup ||
    typeof setup === "string" ||
    setup.status !== "succeeded" ||
    setup.customer !== auth.customerId
  )
    return;
  const pm = setup.payment_method;
  // This release supports cards only; other dynamically offered methods do not activate collection.
  if (
    !pm ||
    typeof pm === "string" ||
    pm.type !== "card" ||
    pm.customer !== auth.customerId
  )
    return;
  await db
    .update(auths)
    .set({ state: "active", paymentMethodId: pm.id })
    .where(
      and(
        eq(auths.id, auth.id),
        eq(auths.practiceId, auth.practiceId),
        eq(auths.state, "pending"),
      ),
    );
}
