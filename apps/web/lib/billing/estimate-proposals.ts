import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import { and, asc, desc, eq, isNull, sql } from "drizzle-orm";
import { TRPCError } from "@trpc/server";
import {
  clients,
  patients,
  practices,
  appointments,
  invoices,
  invoiceItems,
  payments,
  invoiceAdjustments,
  estimateProposalRevisions,
  estimateProposalDecisions,
  type EstimateProposalSnapshot,
} from "@openpims/db";
import type { Database } from "@openpims/db/client";
import { moneyToCents, centsToMoney } from "./invoice-balance";
import { quantityLineTotalCents, isSupportedQuantity } from "../quantity";
import { calculateInvoiceTaxTotals } from "./invoice-tax";
import { billingEnforced, hasHostedFullAccess } from "./plans";
import { isValidClinicalDateInput } from "../records/date-input";
import { formatDateInputForTimeZone } from "../date-input";
import {
  BILLING_INVOICE_LINE_QUANTITY_MIN,
  BILLING_INVOICE_LINE_QUANTITY_MAX,
} from "./policy";

export type ProposalDb = Pick<
  Database,
  "select" | "insert" | "update" | "execute"
>;
const money = z.string().regex(/^\d{1,8}\.\d{2}$/);
const nullableText = (max: number) => z.string().max(max).nullable();
export const estimateProposalSnapshotSchema = z
  .object({
    formatVersion: z.literal(1),
    invoiceId: z.string().guid(),
    clientId: z.string().guid(),
    patientId: z.string().guid().nullable(),
    appointmentId: z.string().guid().nullable(),
    practiceName: z.string().min(1).max(300),
    practicePhone: nullableText(100),
    practiceEmail: nullableText(320),
    clientName: z.string().min(1).max(600),
    patientName: nullableText(300),
    currency: z.string().regex(/^[a-z]{3}$/),
    country: z.string().min(2).max(3),
    timezone: nullableText(100).refine((value) => {
      try {
        new Intl.DateTimeFormat("en-US", { timeZone: value ?? "UTC" });
        return true;
      } catch {
        return false;
      }
    }),
    validUntil: z.string().refine(isValidClinicalDateInput).nullable(),
    taxRatePercent: money.nullable(),
    taxBasis: z.enum(["configured_rate", "stored_totals"]),
    subtotal: money,
    tax: money,
    total: money,
    items: z
      .array(
        z
          .object({
            id: z.string().guid(),
            description: z.string().min(1).max(500),
            quantity: z
              .number()
              .min(BILLING_INVOICE_LINE_QUANTITY_MIN)
              .max(BILLING_INVOICE_LINE_QUANTITY_MAX)
              .refine(isSupportedQuantity),
            unitPrice: money,
            total: money,
            taxable: z.boolean(),
            itemType: z.enum(["service", "product"]),
            itemId: z.string().guid().nullable(),
          })
          .strict(),
      )
      .max(200),
  })
  .strict()
  .superRefine((s, ctx) => {
    const fail = (message: string) => ctx.addIssue({ code: "custom", message });
    if (new Set(s.items.map((i) => i.id)).size !== s.items.length)
      fail("Duplicate proposal lines");
    const subtotal = s.items.reduce(
      (sum, i) =>
        sum + quantityLineTotalCents(moneyToCents(i.unitPrice), i.quantity),
      0,
    );
    if (
      s.items.some(
        (i) =>
          moneyToCents(i.total) !==
          quantityLineTotalCents(moneyToCents(i.unitPrice), i.quantity),
      ) ||
      subtotal !== moneyToCents(s.subtotal) ||
      subtotal + moneyToCents(s.tax) !== moneyToCents(s.total)
    )
      fail("Proposal totals do not match its lines");
    if ((s.taxBasis === "configured_rate") !== (s.taxRatePercent !== null))
      fail("Proposal tax basis is incomplete");
    if (s.taxRatePercent !== null) {
      try {
        const total = calculateInvoiceTaxTotals(
          s.items.map((i) => ({
            lineTotalCents: moneyToCents(i.total),
            taxable: i.taxable,
          })),
          s.taxRatePercent,
        );
        if (total.taxCents !== moneyToCents(s.tax))
          fail("Proposal tax differs from its captured rate");
      } catch {
        fail("Invalid proposal tax rate");
      }
    }
  });
export const proposalNotFound = () =>
  new TRPCError({ code: "NOT_FOUND", message: "Proposal not found" });
export const proposalConflict = (
  message = "The proposal changed. Refresh and review its current version.",
) => new TRPCError({ code: "CONFLICT", message });
export const proposalHash = (snapshot: unknown) =>
  createHash("sha256")
    .update(JSON.stringify(estimateProposalSnapshotSchema.parse(snapshot)))
    .digest("hex");

export async function lockProposal(
  db: ProposalDb,
  practiceId: string,
  invoiceId: string,
) {
  await db.execute(
    sql`select pg_advisory_xact_lock(hashtextextended(${invoiceId}, 0))`,
  );
  const [invoice] = await db
    .select()
    .from(invoices)
    .where(
      and(
        eq(invoices.id, invoiceId),
        eq(invoices.practiceId, practiceId),
        isNull(invoices.deletedAt),
      ),
    )
    .for("update");
  if (!invoice) throw proposalNotFound();
  return invoice;
}
export async function assertProposalWriteAccess(
  db: ProposalDb,
  practiceId: string,
  requireHostedAccess = true,
) {
  const [practice] = await db
    .select()
    .from(practices)
    .where(and(eq(practices.id, practiceId), isNull(practices.deletedAt)))
    .for("share");
  if (!practice) throw proposalNotFound();
  if (practice.recoveryHold)
    throw new TRPCError({
      code: "FORBIDDEN",
      message:
        "Proposal changes are paused while the clinic is in protected recovery.",
    });
  if (
    requireHostedAccess &&
    billingEnforced() &&
    !hasHostedFullAccess(
      practice.subscriptionTier,
      practice.billingStatus,
      practice.trialEndsAt,
    )
  )
    throw new TRPCError({
      code: "FORBIDDEN",
      message:
        "Proposal decisions are unavailable until the clinic's Cloud subscription is active.",
    });
  return practice;
}
export async function assertEstimateMutable(
  db: ProposalDb,
  invoice: typeof invoices.$inferSelect,
) {
  if (
    !invoice.isEstimate ||
    !["draft", "sent"].includes(invoice.status) ||
    moneyToCents(invoice.paidAmount) !== 0
  )
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: "Only unpaid draft or sent estimates can be amended.",
    });
  const [payment] = await db
    .select({ id: payments.id })
    .from(payments)
    .where(and(eq(payments.invoiceId, invoice.id), isNull(payments.deletedAt)))
    .limit(1);
  const [adjustment] = await db
    .select({ id: invoiceAdjustments.id })
    .from(invoiceAdjustments)
    .where(
      and(
        eq(invoiceAdjustments.invoiceId, invoice.id),
        isNull(invoiceAdjustments.deletedAt),
      ),
    )
    .limit(1);
  if (payment || adjustment)
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message:
        "An estimate with payment or adjustment history cannot be amended or converted.",
    });
}
export async function currentProposal(
  db: Pick<Database, "select">,
  practiceId: string,
  invoiceId: string,
) {
  const [revision] = await db
    .select()
    .from(estimateProposalRevisions)
    .where(
      and(
        eq(estimateProposalRevisions.practiceId, practiceId),
        eq(estimateProposalRevisions.invoiceId, invoiceId),
      ),
    )
    .orderBy(desc(estimateProposalRevisions.version))
    .limit(1);
  return revision ?? null;
}
export async function proposalDecision(
  db: Pick<Database, "select">,
  practiceId: string,
  revisionId: string,
) {
  const [decision] = await db
    .select()
    .from(estimateProposalDecisions)
    .where(
      and(
        eq(estimateProposalDecisions.practiceId, practiceId),
        eq(estimateProposalDecisions.revisionId, revisionId),
      ),
    )
    .limit(1);
  return decision ?? null;
}
export async function proposalSource(
  db: ProposalDb,
  practiceId: string,
  invoiceId: string,
) {
  const [source] = await db
    .select({
      invoice: invoices,
      client: clients,
      patient: patients,
      practice: practices,
    })
    .from(invoices)
    .innerJoin(
      practices,
      and(eq(practices.id, practiceId), isNull(practices.deletedAt)),
    )
    .innerJoin(
      clients,
      and(
        eq(clients.id, invoices.clientId),
        eq(clients.practiceId, practiceId),
        isNull(clients.deletedAt),
      ),
    )
    .leftJoin(
      patients,
      and(
        eq(patients.id, invoices.patientId),
        eq(patients.clientId, invoices.clientId),
        eq(patients.practiceId, practiceId),
        isNull(patients.deletedAt),
      ),
    )
    .where(
      and(
        eq(invoices.id, invoiceId),
        eq(invoices.practiceId, practiceId),
        isNull(invoices.deletedAt),
      ),
    )
    .limit(1);
  if (!source || (source.invoice.patientId && !source.patient))
    throw proposalNotFound();
  if (source.invoice.appointmentId) {
    const [appointment] = await db
      .select({ id: appointments.id })
      .from(appointments)
      .where(
        and(
          eq(appointments.id, source.invoice.appointmentId),
          eq(appointments.practiceId, practiceId),
          eq(appointments.clientId, source.invoice.clientId),
          source.invoice.patientId
            ? eq(appointments.patientId, source.invoice.patientId)
            : isNull(appointments.patientId),
          isNull(appointments.deletedAt),
        ),
      )
      .limit(1);
    if (!appointment)
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: "The estimate no longer matches its visit and patient.",
      });
  }
  const items = await db
    .select()
    .from(invoiceItems)
    .where(
      and(
        eq(invoiceItems.invoiceId, invoiceId),
        isNull(invoiceItems.deletedAt),
      ),
    )
    .orderBy(asc(invoiceItems.createdAt), asc(invoiceItems.id));
  if (
    source.invoice.isEstimate &&
    items.some((i) => i.sourcePrescriptionId || i.sourceDispenseChargeId)
  )
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message:
        "Medication dispense charges must be managed through Charge capture, not a financial proposal.",
    });
  return { ...source, items };
}
function projection(source: Awaited<ReturnType<typeof proposalSource>>) {
  return {
    invoiceId: source.invoice.id,
    clientId: source.invoice.clientId,
    patientId: source.invoice.patientId,
    appointmentId: source.invoice.appointmentId,
    validUntil: source.invoice.dueDate,
    subtotal: centsToMoney(moneyToCents(source.invoice.subtotal)),
    tax: centsToMoney(moneyToCents(source.invoice.tax)),
    total: centsToMoney(moneyToCents(source.invoice.total)),
    items: source.items.map((i) => ({
      id: i.id,
      description: i.description,
      quantity: i.quantity,
      unitPrice: centsToMoney(moneyToCents(i.unitPrice)),
      total: centsToMoney(moneyToCents(i.total)),
      taxable: i.taxable,
      itemType: i.itemType,
      itemId: i.itemId,
    })),
  };
}
export async function assertCurrentProposal(
  db: ProposalDb,
  practiceId: string,
  invoiceId: string,
  revisionId: string,
  expectedHash: string,
) {
  const revision = await currentProposal(db, practiceId, invoiceId);
  if (
    !revision ||
    revision.id !== revisionId ||
    revision.contentHash !== expectedHash ||
    proposalHash(revision.snapshot) !== expectedHash
  )
    throw proposalConflict();
  const source = await proposalSource(db, practiceId, invoiceId),
    p = projection(source),
    s = revision.snapshot;
  if (
    JSON.stringify({
      ...p,
      items: [...p.items].sort((a, b) => a.id.localeCompare(b.id)),
    }) !==
    JSON.stringify({
      invoiceId: s.invoiceId,
      clientId: s.clientId,
      patientId: s.patientId,
      appointmentId: s.appointmentId,
      validUntil: s.validUntil,
      subtotal: s.subtotal,
      tax: s.tax,
      total: s.total,
      items: estimateProposalSnapshotSchema
        .parse(s)
        .items.sort((a, b) => a.id.localeCompare(b.id)),
    })
  )
    throw proposalConflict(
      "Saved estimate lines differ from this proposal. Save and review a new version.",
    );
  return { revision, source };
}
export function assertProposalNotExpired(snapshot: EstimateProposalSnapshot) {
  if (
    snapshot.validUntil &&
    snapshot.validUntil <
      formatDateInputForTimeZone(new Date(), snapshot.timezone)
  )
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message:
        "This proposal expired. Ask the clinic to save and share a new version.",
    });
}
/** Caller holds the canonical invoice advisory lock and performs the line write atomically. */
export async function appendProposalRevision(
  db: ProposalDb,
  args: {
    practiceId: string;
    invoiceId: string;
    user: { id: string; name?: string | null };
    operationId?: string;
    taxRatePercent?: string | null;
  },
) {
  const source = await proposalSource(db, args.practiceId, args.invoiceId);
  await assertEstimateMutable(db, source.invoice);
  const previous = await currentProposal(db, args.practiceId, args.invoiceId);
  const snapshot = estimateProposalSnapshotSchema.parse({
    formatVersion: 1,
    ...projection(source),
    practiceName: source.practice.name,
    practicePhone: source.practice.phone,
    practiceEmail: source.practice.email,
    clientName: `${source.client.firstName} ${source.client.lastName}`.trim(),
    patientName: source.patient?.name ?? null,
    currency: previous?.snapshot.currency ?? source.practice.currency ?? "usd",
    country: previous?.snapshot.country ?? source.practice.country ?? "US",
    timezone: source.practice.timezone,
    taxBasis: args.taxRatePercent != null ? "configured_rate" : "stored_totals",
    taxRatePercent: args.taxRatePercent ?? null,
  });
  const [revision] = await db
    .insert(estimateProposalRevisions)
    .values({
      practiceId: args.practiceId,
      invoiceId: args.invoiceId,
      clientId: source.invoice.clientId,
      patientId: source.invoice.patientId,
      appointmentId: source.invoice.appointmentId,
      version: (previous?.version ?? 0) + 1,
      previousRevisionId: previous?.id ?? null,
      operationId: args.operationId ?? randomUUID(),
      snapshot,
      contentHash: proposalHash(snapshot),
      createdAt: sql`clock_timestamp()`,
      createdBy: args.user.id,
      authorName: args.user.name ?? "Clinic staff",
    })
    .returning();
  return revision!;
}
