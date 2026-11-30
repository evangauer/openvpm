import { randomBytes, randomUUID } from "node:crypto";
import { NextRequest } from "next/server";
import { portalSessionCookieName } from "@/lib/portal/session";
import { and, eq, sql } from "drizzle-orm";
import { describe, expect, it, vi } from "vitest";
import * as schema from "../../../../packages/db/schema/index";
import {
  disposableClinic,
  type DisposableClinic,
} from "./helpers/disposable-clinic";
import { runGoldenClinic } from "./helpers/golden-clinic";
import { withTenant } from "@/lib/tenant-db";
import { hashPortalSessionToken } from "@/lib/portal/tokens";

vi.mock("@/lib/webhook-dispatcher", () => ({ dispatchWebhookEvent: vi.fn() }));
const processor = vi.hoisted(() => ({ checkout: vi.fn(async () => ({ url: "https://checkout.stripe.com/synthetic-only" })) }));
vi.mock("@/lib/stripe", async (original) => ({ ...await original<typeof import("@/lib/stripe")>(), createCheckoutSession: processor.checkout }));
vi.mock("@/lib/rate-limit", () => ({
  rateLimit: vi.fn(async () => ({ success: true })),
}));
const run =
  process.env.ESTIMATE_PROPOSAL_DB_INTEGRATION === "1"
    ? describe.sequential
    : describe.skip;
run(
  "immutable financial proposal workflows with PostgreSQL and restricted RLS",
  () => {
    it("saves amendments without stock changes, binds owner responses, rejects stale conversion and converts once", async () => {
      const original = process.env.DATABASE_URL,
        fixture = await disposableClinic();
      let restoredFixture: DisposableClinic | undefined;
      try {
        vi.stubEnv(
          "NEXTAUTH_SECRET",
          "synthetic-proposal-token-signing-secret",
        );
        process.env.DATABASE_URL = fixture.appUrl;
        const s = await runGoldenClinic(fixture),
          { practice, client, patient, doctor, context } = s;
        const [
          { billingRouter },
          { estimateProposalsRouter },
          { templatesRouter },
        ] = await Promise.all([
          import("../routers/billing"),
          import("../routers/estimate-proposals"),
          import("../routers/templates"),
        ]);
        const staff = billingRouter.createCaller(context()),
          proposals = estimateProposalsRouter.createCaller(context());
        const [otherPet] = await fixture.ownerDb
          .insert(schema.patients)
          .values({
            practiceId: practice.id,
            clientId: client.id,
            name: "Juniper Fictional",
            species: "feline",
          })
          .returning();
        const [otherClient] = await fixture.ownerDb
          .insert(schema.clients)
          .values({
            practiceId: practice.id,
            firstName: "Other",
            lastName: "Household",
          })
          .returning();
        const [vet] = await fixture.ownerDb
          .insert(schema.users)
          .values({
            practiceId: practice.id,
            email: "proposal-vet@example.invalid",
            name: "Synthetic Veterinarian",
            passwordHash: "not-a-login",
            role: "veterinarian",
            isVeterinarian: true,
          })
          .returning();
        const [product] = await fixture.ownerDb
          .insert(schema.products)
          .values({
            practiceId: practice.id,
            name: "Synthetic estimate product",
            unitPrice: "12.34",
            taxable: true,
            inventoryTracked: true,
            stockQuantity: 10,
          })
          .returning();
        const token = randomBytes(32).toString("hex");
        const [session] = await fixture.ownerDb
          .insert(schema.portalSessions)
          .values({
            practiceId: practice.id,
            clientId: client.id,
            tokenHash: hashPortalSessionToken(token),
            expiresAt: new Date(Date.now() + 3_600_000),
          })
          .returning();
        const owner = (id = client.id) =>
          estimateProposalsRouter.createCaller({
            db: fixture.db,
            portalClient: { id, practiceId: practice.id },
            portalSessionId: session!.id,
            ip: "127.0.0.1",
          } as never);
        const stock = async () =>
          (
            await fixture.ownerDb
              .select()
              .from(schema.products)
              .where(eq(schema.products.id, product!.id))
          )[0]!.stockQuantity;
        const invoice = await staff.createInvoice({
          clientId: client.id,
          patientId: patient.id,
          isEstimate: true,
          dueDate: "2099-12-31",
          items: [
            {
              description: "Fictional proposed product",
              quantity: 1,
              unitPrice: "12.34",
              itemType: "product",
              itemId: product!.id,
            },
          ],
        });
        const first = (await proposals.get({ invoiceId: invoice.id })).current!;
        expect(first.version).toBe(1);
        expect(first.snapshot.total).toBe("13.33");
        expect(await stock()).toBe(10);
        expect(await owner().ownerList()).toEqual([]);
        const target = {
          invoiceId: invoice.id,
          revisionId: first.id,
          expectedHash: first.contentHash,
        };
        await expect(
          staff.convertEstimateToInvoice({
            id: invoice.id,
            expectedUpdatedAt: invoice.updatedAt,
          }),
        ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
        await expect(
          estimateProposalsRouter
            .createCaller(context(vet!))
            .publish({ ...target, reviewed: true }),
        ).rejects.toMatchObject({ code: "FORBIDDEN" });
        await expect(
          estimateProposalsRouter
            .createCaller(context(s.foreignDoctor))
            .get({ invoiceId: invoice.id }),
        ).rejects.toMatchObject({ code: "NOT_FOUND" });
        await proposals.publish({ ...target, reviewed: true });
        expect((await owner().ownerList())?.[0]?.snapshot.patientName).toBe(
          patient.name,
        );
        await expect(
          owner(otherClient!.id).ownerDetail({ revisionId: first.id }),
        ).rejects.toMatchObject({ code: "NOT_FOUND" });
        await expect(
          owner(otherClient!.id).ownerDecide({
            ...target,
            operationId: randomUUID(),
            decision: "accepted",
            reviewed: true,
          }),
        ).rejects.toMatchObject({ code: "NOT_FOUND" });
        const response = {
          ...target,
          operationId: randomUUID(),
          decision: "accepted" as const,
          reviewed: true as const,
        };
        const accepted = await Promise.all([
          owner().ownerDecide(response),
          owner().ownerDecide(response),
        ]);
        expect(accepted[0]!.id).toBe(accepted[1]!.id);
        expect(accepted[0]!.source).toBe("owner_portal");
        const update = {
          id: invoice.id,
          expectedUpdatedAt: invoice.updatedAt,
          operationId: randomUUID(),
          dueDate: "2099-12-31",
          items: [
            {
              description: "Amended fictional product",
              quantity: 2,
              unitPrice: "15.00",
              itemType: "product" as const,
              itemId: product!.id,
            },
          ],
        };
        const edited = await staff.updateEstimate(update),
          retry = await staff.updateEstimate(update);
        expect(edited.revision.id).toBe(retry.revision.id);
        expect(edited.revision.version).toBe(2);
        expect(edited.revision.snapshot.total).toBe("32.40");
        expect(await stock()).toBe(10);
        expect(
          (await owner().ownerDetail({ revisionId: first.id })).isCurrent,
        ).toBe(false);
        await expect(
          staff.convertEstimateToInvoice({
            id: invoice.id,
            expectedUpdatedAt: invoice.updatedAt,
            acceptedRevisionId: first.id,
            acceptedDecisionId: accepted[0]!.id,
            expectedHash: first.contentHash,
          }),
        ).rejects.toMatchObject({ code: "CONFLICT" });
        const latestInvoice = await staff.getInvoice({ id: invoice.id }),
          secondTarget = {
            invoiceId: invoice.id,
            revisionId: edited.revision.id,
            expectedHash: edited.revision.contentHash,
          };
        await proposals.publish({ ...secondTarget, reviewed: true });
        const secondAccepted = await owner().ownerDecide({
          ...secondTarget,
          operationId: randomUUID(),
          decision: "accepted",
          reviewed: true,
        });
        // Changed catalog prices/tax do not rewrite an accepted price or trigger stock early.
        await fixture.ownerDb
          .update(schema.products)
          .set({ unitPrice: "99.00" })
          .where(eq(schema.products.id, product!.id));
        await fixture.ownerDb
          .update(schema.practices)
          .set({ taxRatePercent: "20.00" })
          .where(eq(schema.practices.id, practice.id));
        await expect(
          withTenant(fixture.db, practice.id, (tx) =>
            tx
              .update(schema.invoices)
              .set({ isEstimate: false })
              .where(eq(schema.invoices.id, invoice.id)),
          ),
        ).rejects.toThrow();
        await expect(
          withTenant(fixture.db, practice.id, (tx) =>
            tx
              .update(schema.invoices)
              .set({
                isEstimate: false,
                acceptedEstimateRevisionId: edited.revision.id,
                acceptedEstimateDecisionId: secondAccepted!.id,
                total: "1.00",
              })
              .where(eq(schema.invoices.id, invoice.id)),
          ),
        ).rejects.toThrow();
        const conversion = {
          id: invoice.id,
          expectedUpdatedAt: latestInvoice.updatedAt,
          acceptedRevisionId: edited.revision.id,
          acceptedDecisionId: secondAccepted!.id,
          expectedHash: edited.revision.contentHash,
        };
        const converted = await Promise.all([
          staff.convertEstimateToInvoice(conversion),
          staff.convertEstimateToInvoice(conversion),
        ]);
        expect(converted[0]!.id).toBe(converted[1]!.id);
        expect(converted[0]!.total).toBe("32.40");
        expect(converted[0]!.acceptedEstimateRevisionId).toBe(
          edited.revision.id,
        );
        expect(await stock()).toBe(8);
        expect(
          await fixture.ownerDb
            .select()
            .from(schema.auditLog)
            .where(
              and(
                eq(schema.auditLog.entityId, invoice.id),
                eq(schema.auditLog.action, "estimate_converted"),
              ),
            ),
        ).toHaveLength(1);
        await expect(
          withTenant(fixture.db, practice.id, (tx) =>
            tx
              .update(schema.invoices)
              .set({ isEstimate: true })
              .where(eq(schema.invoices.id, invoice.id)),
          ),
        ).rejects.toThrow();
        expect(
          (await owner().ownerDetail({ revisionId: edited.revision.id }))
            .converted,
        ).toBe(true);
        // Evidence cannot be reassigned or rewritten, even after conversion.
        for (const change of [
          { clientId: otherClient!.id },
          { patientId: otherPet!.id },
        ])
          await expect(
            withTenant(fixture.db, practice.id, (tx) =>
              tx
                .update(schema.invoices)
                .set(change)
                .where(eq(schema.invoices.id, invoice.id)),
            ),
          ).rejects.toThrow();
        await expect(
          withTenant(fixture.db, practice.id, (tx) =>
            tx
              .update(schema.estimateProposalDecisions)
              .set({ decision: "declined" })
              .where(
                eq(schema.estimateProposalDecisions.id, secondAccepted!.id),
              ),
          ),
        ).rejects.toThrow();
        expect(
          await withTenant(fixture.db, s.foreignDoctor.practiceId, (tx) =>
            tx.select().from(schema.estimateProposalRevisions),
          ),
        ).toEqual([]);
        // An existing veterinarian may still apply a service template to a draft estimate.
        const next = await staff.createInvoice({
          clientId: client.id,
          patientId: otherPet!.id,
          isEstimate: true,
          items: [
            {
              description: "Fictional consultation",
              quantity: 1,
              unitPrice: "10.00",
              itemType: "service",
            },
          ],
        });
        const [template] = await fixture.ownerDb
          .insert(schema.treatmentTemplates)
          .values({
            practiceId: practice.id,
            name: "Synthetic proposal template",
          })
          .returning();
        await fixture.ownerDb.insert(schema.treatmentTemplateItems).values({
          templateId: template!.id,
          itemType: "service",
          description: "Synthetic template service",
          defaultQuantity: 1,
          defaultUnitPrice: "10.00",
          sortOrder: 0,
        });
        await templatesRouter
          .createCaller(context(vet!))
          .applyToInvoice({ invoiceId: next.id, templateId: template!.id });
        expect(
          (await proposals.get({ invoiceId: next.id })).current!.version,
        ).toBe(2);
        // An accepted currency stays fixed when clinic defaults change; the owner sees
        // the issued ledger, with credits and refunds separate from the original total.
        await fixture.ownerDb
          .update(schema.practices)
          .set({ currency: "cad", country: "CA" })
          .where(eq(schema.practices.id, practice.id));
        const { portalRouter } = await import("../routers/portal");
        const portal = (id = client.id) =>
          portalRouter.createCaller({
            db: fixture.db,
            portalClient: { id, practiceId: practice.id },
            portalSessionId: session!.id,
            ip: "127.0.0.1",
          } as never);
        await expect(
          portal().getInvoice({ id: invoice.id }),
        ).rejects.toMatchObject({ code: "NOT_FOUND" });
        await staff.updateInvoiceStatus({ id: invoice.id, status: "sent" });
        await staff.recordPayment({
          invoiceId: invoice.id,
          operationId: randomUUID(),
          amount: "20.00",
          method: "cash",
          notes: "Private payment note",
        });
        const payment = (
          await staff.listPayments({ invoiceId: invoice.id })
        )[0]!;
        await staff.refundPayment({
          paymentId: payment.id,
          amount: "5.00",
          reason: "Private refund reason",
        });
        await staff.applyInvoiceAdjustment({
          invoiceId: invoice.id,
          operationId: randomUUID(),
          type: "credit",
          amount: "2.00",
          reason: "Private credit reason",
        });
        const { createInvoicePaymentToken } =
          await import("@/lib/billing/invoice-payment-tokens");
        const paymentToken = createInvoicePaymentToken({
          invoiceId: invoice.id,
          clientId: client.id,
          practiceId: practice.id,
        });
        expect(
          await portalRouter
            .createCaller({
              db: fixture.db,
              session: null,
              ip: "127.0.0.1",
            } as never)
            .getInvoicePayment({ token: paymentToken }),
        ).toMatchObject({ currency: "usd", country: "US" });
        const detail = await portal().getInvoice({ id: invoice.id });
        expect(detail).toMatchObject({
          total: "32.40",
          paidAmount: "15.00",
          adjustedAmount: "2.00",
          balanceDue: "15.40",
          currency: "usd",
          country: "US",
          acceptedVersion: 2,
          patientName: patient.name,
        });
        expect(detail.payments.map((p) => p.amount).sort()).toEqual([
          "-5.00",
          "20.00",
        ]);
        expect(JSON.stringify(detail)).not.toMatch(
          /Private|externalId|receivedBy/,
        );
        await expect(
          portal(otherClient!.id).getInvoice({ id: invoice.id }),
        ).rejects.toMatchObject({ code: "NOT_FOUND" });
        await expect(
          portal().getInvoice({ id: next.id }),
        ).rejects.toMatchObject({ code: "NOT_FOUND" });
        const { GET } =
          await import("@/app/api/portal/invoices/[invoiceId]/pdf/route");
        const download = (id: string, cookie = token) =>
          GET(
            new NextRequest(`http://localhost/api/portal/invoices/${id}/pdf`, {
              headers: { cookie: `${portalSessionCookieName()}=${cookie}` },
            }),
            { params: Promise.resolve({ invoiceId: id }) },
          );
        const pdf = await download(invoice.id);
        expect(pdf.status).toBe(200);
        expect(pdf.headers.get("Cache-Control")).toBe("private, no-store");
        expect(
          Buffer.from(await pdf.arrayBuffer())
            .subarray(0, 4)
            .toString(),
        ).toBe("%PDF");
        expect((await download(invoice.id, "")).status).toBe(404);
        expect((await download(next.id)).status).toBe(404);
        const otherToken = randomBytes(32).toString("hex");
        await fixture.ownerDb.insert(schema.portalSessions).values({
          practiceId: practice.id,
          clientId: otherClient!.id,
          tokenHash: hashPortalSessionToken(otherToken),
          expiresAt: new Date(Date.now() + 3600000),
        });
        expect((await download(invoice.id, otherToken)).status).toBe(404);
        const [ledgerPet] = await fixture.ownerDb.insert(schema.patients).values({ practiceId: practice.id, clientId: client.id, name: "Fictional ledger patient", species: "canine" }).returning();
        const cad = await staff.createInvoice({
          clientId: client.id,
          patientId: ledgerPet!.id,
          items: [
            {
              description: "Canadian currency synthetic service",
              quantity: 1,
              unitPrice: "10.00",
              itemType: "service",
            },
          ],
        });
        await staff.updateInvoiceStatus({ id: cad.id, status: "sent" });
        const cadPaymentToken = createInvoicePaymentToken({ invoiceId: cad.id, clientId: client.id, practiceId: practice.id });
        const publicPortal = portalRouter.createCaller({ db: fixture.db, session: null, ip: "127.0.0.1" } as never);
        const { POST: checkout } = await import("@/app/api/portal/checkout/route");
        const tryCheckout = () => checkout(new NextRequest("http://localhost/api/portal/checkout", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ paymentToken: cadPaymentToken }) }));
        processor.checkout.mockClear();
        expect((await portal().getInvoices({})).map(row => row.id)).toContain(cad.id);
        await fixture.ownerDb.update(schema.patients).set({ deletedAt: new Date() }).where(eq(schema.patients.id, ledgerPet!.id));
        expect((await portal().getInvoices({})).map(row => row.id)).not.toContain(cad.id);
        await expect(portal().getInvoice({ id: cad.id })).rejects.toMatchObject({ code: "NOT_FOUND" });
        expect((await download(cad.id)).status).toBe(404);
        await expect(publicPortal.getInvoicePayment({ token: cadPaymentToken })).rejects.toMatchObject({ code: "NOT_FOUND" });
        expect((await tryCheckout()).status).toBe(404);
        await fixture.ownerDb.update(schema.patients).set({ deletedAt: null, clientId: otherClient!.id }).where(eq(schema.patients.id, ledgerPet!.id));
        expect((await portal().getInvoices({})).map(row => row.id)).not.toContain(cad.id);
        await expect(portal().getInvoice({ id: cad.id })).rejects.toMatchObject({ code: "NOT_FOUND" });
        await expect(publicPortal.getInvoicePayment({ token: cadPaymentToken })).rejects.toMatchObject({ code: "NOT_FOUND" });
        expect((await tryCheckout()).status).toBe(404);
        expect(processor.checkout).not.toHaveBeenCalled();
        // A household-level invoice without a patient remains available.
        await fixture.ownerDb.update(schema.invoices).set({ patientId: null }).where(eq(schema.invoices.id, cad.id));
        await expect(publicPortal.getInvoicePayment({ token: cadPaymentToken })).resolves.toMatchObject({ total: "12.00" });
        expect((await portal().getInvoices({})).map(row => row.id)).toContain(cad.id);
        await expect(portal().getInvoice({ id: cad.id })).resolves.toMatchObject({ total: "12.00", patientName: null });
        await fixture.ownerDb.update(schema.patients).set({ clientId: client.id }).where(eq(schema.patients.id, ledgerPet!.id));
        await fixture.ownerDb.update(schema.invoices).set({ patientId: ledgerPet!.id }).where(eq(schema.invoices.id, cad.id));
        const summary = await staff.arSummary();
        expect(summary.currency).toBe("cad");
        expect(summary.outstanding).toBe("12.00");
        expect(
          summary.byCurrency.find((row) => row.currency === "usd")?.outstanding,
        ).toBe("15.40");
        expect(
          summary.byCurrency.find((row) => row.currency === "cad")?.outstanding,
        ).toBe("12.00");
        // Staff-recorded declines remain attributed and cannot authorize conversion.
        const nextRevision = (await proposals.get({ invoiceId: next.id }))
          .current!;
        const nextTarget = {
          invoiceId: next.id,
          revisionId: nextRevision.id,
          expectedHash: nextRevision.contentHash,
        };
        await proposals.publish({ ...nextTarget, reviewed: true });
        const decline = await proposals.recordDecision({
          ...nextTarget,
          operationId: randomUUID(),
          decision: "declined",
          ownerName: "Synthetic Client",
          channel: "phone",
          reviewed: true,
          decidedAt: new Date(),
          note: "Owner declined the complete proposal.",
        });
        expect(decline?.source).toBe("staff_recorded");
        await expect(
          staff.convertEstimateToInvoice({
            id: next.id,
            expectedUpdatedAt: (await staff.getInvoice({ id: next.id }))
              .updatedAt,
            acceptedRevisionId: nextRevision.id,
            acceptedDecisionId: decline!.id,
            expectedHash: nextRevision.contentHash,
          }),
        ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
        // PostgreSQL microseconds are truncated in portable JSON dates. A stable
        // line identity comparison preserves agreement despite the restored order.
        await fixture.ownerDb.execute(
          sql`with ranked as(select id,row_number() over(order by id desc) n from invoice_items where invoice_id=${next.id} and deleted_at is null) update invoice_items i set created_at='2026-01-01T00:00:00Z'::timestamptz+ranked.n*interval '0.0001 seconds' from ranked where i.id=ranked.id`,
        );
        const { assertCurrentProposal } =
          await import("@/lib/billing/estimate-proposals");
        await withTenant(fixture.db, practice.id, (tx) =>
          assertCurrentProposal(
            tx,
            practice.id,
            next.id,
            nextRevision.id,
            nextRevision.contentHash,
          ),
        );
        // Live hold is authoritative even when the caller's session predates it.
        await fixture.ownerDb
          .update(schema.practices)
          .set({
            recoveryHold: true,
            recoveryHoldSetAt: new Date(),
            recoveryHoldReason: "Synthetic recovery gate check",
          })
          .where(eq(schema.practices.id, practice.id));
        await expect(
          staff.updateEstimate({
            ...update,
            id: next.id,
            expectedUpdatedAt: next.updatedAt,
            operationId: randomUUID(),
          }),
        ).rejects.toMatchObject({ code: "FORBIDDEN" });
        await expect(
          staff.convertEstimateToInvoice(conversion),
        ).rejects.toMatchObject({ code: "FORBIDDEN" });
        // Retain archived source lines and historical actors in a portable backup.
        await fixture.ownerDb
          .update(schema.users)
          .set({ role: "viewer", deletedAt: new Date() })
          .where(eq(schema.users.id, doctor.id));
        const backupLib = await import("@/lib/backup/export");
        const backup = JSON.parse(
          JSON.stringify(
            await backupLib.exportPracticeData(
              fixture.ownerDb,
              practice.id,
              new Date().toISOString(),
            ),
          ),
        );
        expect(backupLib.validatePracticeExportRestore(backup)).toMatchObject({
          valid: true,
        });
        expect(backup.estimateProposalRevisions).toHaveLength(4);
        expect(
          backup.invoiceItems.some(
            (i: any) => i.id === first.snapshot.items[0]!.id && i.deletedAt,
          ),
        ).toBe(true);
        for (const mutate of [
          (b: any) => {
            b.estimateProposalRevisions[0].contentHash = "0".repeat(64);
          },
          (b: any) => {
            delete b.estimateProposalRevisions[0].operationId;
          },
          (b: any) => {
            b.estimateProposalDecisions[0].operationId = "bad";
          },
          (b: any) => {
            b.estimateProposalRevisions[0].createdAt = null;
          },
          (b: any) => {
            b.products = b.products.filter((p: any) => p.id !== product!.id);
            b.counts.products = b.products.length;
          },

          (b: any) => {
            b.estimateProposalDecisions[0].clientId = otherClient!.id;
          },
          (b: any) => {
            b.invoiceItems.find(
              (i: any) => i.id === first.snapshot.items[0]!.id,
            ).description = "Altered old price source";
          },
          (b: any) => {
            b.invoices.find(
              (i: any) => i.id === invoice.id,
            ).acceptedEstimateDecisionId = decline!.id;
          },
        ]) {
          const bad = structuredClone(backup);
          mutate(bad);
          expect(backupLib.validatePracticeExportRestore(bad).valid).toBe(
            false,
          );
        }
        const foreignFamily = structuredClone(backup);
        for (const section of [
          "estimateProposalRevisions",
          "estimateProposalDecisions",
          "invoices",
          "clients",
          "patients",
          "users",
          "appointments",
        ]) {
          for (const row of foreignFamily[section])
            row.practiceId = s.foreignDoctor.practiceId;
        }
        expect(
          backupLib.validatePracticeExportRestore(foreignFamily).valid,
        ).toBe(false);
        const detachedLines = structuredClone(backup),
          oldLine = detachedLines.invoiceItems.find(
            (i: any) => i.id === nextRevision.snapshot.items[0]!.id,
          );
        detachedLines.invoiceItems.push({ ...oldLine, id: randomUUID() });
        oldLine.deletedAt = new Date().toISOString();
        detachedLines.counts.invoiceItems++;
        expect(
          backupLib.validatePracticeExportRestore(detachedLines).valid,
        ).toBe(false);
        backup.estimateProposalRevisions.reverse();
        process.env.DATABASE_URL = original;
        restoredFixture = await disposableClinic();
        await restoredFixture.ownerDb.insert(schema.practices).values({
          id: practice.id,
          name: "Synthetic financial recovery clinic",
        });
        const restored = await backupLib.restorePracticeData(
          restoredFixture.ownerDb,
          practice.id,
          backup,
          { allowOwnerLegalEvidenceRestore: true },
        );
        expect(restored.restored.estimateProposalRevisions).toBe(4);
        expect(restored.restored.estimateProposalDecisions).toBe(3);
        const normalized = (rows: any[]) =>
          JSON.parse(JSON.stringify(rows)).sort((a: any, b: any) =>
            a.id.localeCompare(b.id),
          );
        await assertCurrentProposal(
          restoredFixture.ownerDb,
          practice.id,
          next.id,
          nextRevision.id,
          nextRevision.contentHash,
        );
        const matches = await restoredFixture.ownerDb.execute(
          sql`select estimate_proposal_matches_invoice(${nextRevision.id}) as matches`,
        );
        expect(matches[0]?.matches).toBe(true);
        const roundtrip = await backupLib.exportPracticeData(
          restoredFixture.ownerDb,
          practice.id,
          new Date().toISOString(),
        );
        expect(normalized(roundtrip.estimateProposalRevisions)).toEqual(
          normalized(backup.estimateProposalRevisions),
        );
        expect(normalized(roundtrip.estimateProposalDecisions)).toEqual(
          normalized(backup.estimateProposalDecisions),
        );
        expect(
          roundtrip.invoices.find(
            (i) => (i as { id: string }).id === invoice.id,
          ),
        ).toMatchObject({
          acceptedEstimateRevisionId: edited.revision.id,
          acceptedEstimateDecisionId: secondAccepted!.id,
          total: "32.40",
          paidAmount: "15.00",
        });
      } finally {
        process.env.DATABASE_URL = original;
        vi.unstubAllEnvs();
        await restoredFixture?.close();
        await fixture.close();
      }
    }, 240_000);
  },
);
