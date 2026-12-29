import { createHash, randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import * as schema from "../../../../packages/db/schema/index";
import {
  exportPracticeData,
  restorePracticeData,
  type PracticeExportSection,
} from "@/lib/backup/export";
import { IMPORT_MAX_ROWS } from "@/lib/import/policy";
import { inboundSmsDedupeKey } from "@/lib/messaging/inbound";
import { withTenant, withTenantReadOnlySnapshot } from "@/lib/tenant-db";
import type { TRPCContext } from "../trpc";
import {
  disposableClinic,
  type DisposableClinic,
} from "./helpers/disposable-clinic";

vi.mock("@/lib/webhook-dispatcher", () => ({ dispatchWebhookEvent: vi.fn() }));

const integration =
  process.env.DISPOSABLE_RESTORE_DB_INTEGRATION === "1"
    ? describe
    : describe.skip;

type Backup = Record<PracticeExportSection, Record<string, unknown>[]> & {
  practiceId: string;
  counts: Record<string, number>;
};

integration("Restoring and importing a large clinic", () => {
  let clinic: DisposableClinic;
  const practiceId = randomUUID();
  let backup: Backup;

  const readBackup = async (id: string): Promise<Backup> =>
    JSON.parse(
      JSON.stringify(
        await withTenantReadOnlySnapshot(clinic.db, id, (tx) =>
          exportPracticeData(tx, id, new Date().toISOString()),
        ),
      ),
    );
  const restore = (id: string, data: Backup) =>
    withTenant(clinic.db, id, (tx) =>
      restorePracticeData(tx, id, data, { recoveryHoldDb: clinic.db }),
    );
  const newPractice = async (name: string, id = randomUUID()) => {
    await clinic.ownerDb.insert(schema.practices).values({ id, name });
    return id;
  };
  const emptyDatabase = () =>
    clinic.owner.unsafe("truncate practices, audit_log cascade");
  const byId = (rows: Record<string, unknown>[]) =>
    [...rows].sort((a, b) => String(a.id).localeCompare(String(b.id)));

  /** A clinic with one vet, one client with a pet, and an exam to offer them. */
  const planClinic = async (name: string) => {
    const id = await newPractice(name);
    const staff = randomUUID();
    const client = randomUUID();
    const patient = randomUUID();
    const service = randomUUID();
    await clinic.owner.unsafe(
      `insert into users (id, practice_id, name, email, password_hash, role)
         values ('${staff}', '${id}', 'Synthetic vet', '${staff}@example.invalid', 'synthetic-not-a-login', 'veterinarian');
       insert into clients (id, practice_id, first_name, last_name)
         values ('${client}', '${id}', 'Synthetic', 'Owner');
       insert into patients (id, practice_id, client_id, name, species)
         values ('${patient}', '${id}', '${client}', 'Synthetic pet', 'canine');
       insert into services (id, practice_id, name, code, default_price)
         values ('${service}', '${id}', 'Exam', 'EXAM', 50);`,
    );
    const plan = (planId: string) => `
      insert into visit_treatment_plans
          (id, practice_id, client_id, patient_id, created_by, title, operation_id, operation_payload_hash)
        values ('${planId}', '${id}', '${client}', '${patient}', '${staff}', 'Synthetic plan', gen_random_uuid(), repeat('b', 64));`;
    // The database accepts a revision only after its lines, with their hash.
    const revision = (
      planId: string,
      number: number,
      price: number,
      revisionId = randomUUID(),
    ) => `
      insert into visit_treatment_plan_revision_lines
          (practice_id, plan_id, revision_id, sort_order, description, offered_quantity,
           unit_price, line_subtotal, tax_amount, line_total, taxable, item_type, service_id)
        values ('${id}', '${planId}', '${revisionId}', 0, 'Exam', 1,
           ${price}, ${price}, 0, ${price}, false, 'service', '${service}');
      insert into visit_treatment_plan_revisions
          (id, practice_id, plan_id, revision_number, currency, subtotal, tax, total,
           authored_by, operation_id, operation_payload_hash, content_sha256)
        values ('${revisionId}', '${id}', '${planId}', ${number}, 'USD', ${price}, 0, ${price},
           '${staff}', gen_random_uuid(), repeat('a', 64),
           compute_visit_treatment_plan_revision_sha256(
             '${id}', '${planId}', '${revisionId}', ${number}, 'USD', ${price}, 0, ${price}));`;
    return { id, staff, client, patient, plan, revision };
  };

  beforeAll(async () => {
    clinic = await disposableClinic();
    await newPractice("Synthetic large clinic", practiceId);
    // More clients than fit in one insert (27 values each, 65,534 at most),
    // and more audit entries (11 values each).
    await clinic.owner.unsafe(
      `insert into users (practice_id, name, email, password_hash, role)
         values ('${practiceId}', 'Synthetic staff', 'staff@example.invalid', 'synthetic-not-a-login', 'admin');
       insert into locations (practice_id, name, is_primary)
         values ('${practiceId}', 'Main', true);
       insert into clients (practice_id, first_name, last_name, email)
         select '${practiceId}', 'Owner', n, 'owner-' || n || '@example.invalid'
         from generate_series(1, 2600) n;
       insert into patients (practice_id, client_id, name, species)
         select practice_id, id, 'Pet ' || last_name, 'canine' from clients;
       insert into patient_weights (patient_id, weight_kg)
         select id, 4.2 from patients;
       insert into invoices (practice_id, client_id, patient_id, status, subtotal, tax, total, paid_amount)
         select practice_id, client_id, id, 'paid', 10, 0, 10, 10 from patients;
       insert into invoice_items (invoice_id, description, unit_price, total, item_type)
         select invoices.id, 'Exam ' || n, 5, 5, 'service' from invoices, generate_series(1, 2) n;
       insert into payments (invoice_id, amount, method)
         select id, 10, 'cash' from invoices;
       insert into audit_log (practice_id, user_id, action, entity_type, entity_id, changes)
         select practice_id, users.id, 'update', 'client', users.id, jsonb_build_object('step', n)
         from users, generate_series(1, 6100) n;`,
    );
    backup = await readBackup(practiceId);
  }, 180_000);

  afterAll(async () => clinic?.close());

  it("brings back every row when a table has more than one statement can hold", async () => {
    expect(backup.counts).toMatchObject({
      clients: 2600,
      patients: 2600,
      patientWeights: 2600,
      invoices: 2600,
      invoiceItems: 5200,
      payments: 2600,
      auditLog: 6100,
    });
    await emptyDatabase();
    await newPractice("Synthetic large clinic", practiceId);
    const result = await restore(practiceId, backup);
    expect(result.restored).toMatchObject({
      clients: 2600,
      patients: 2600,
      patientWeights: 2600,
      invoices: 2600,
      invoiceItems: 5200,
      payments: 2600,
      auditLog: 6100,
    });
    const restored = await readBackup(practiceId);
    for (const section of [
      "clients",
      "patients",
      "patientWeights",
      "invoices",
      "invoiceItems",
      "payments",
      "auditLog",
    ] as const) {
      expect(byId(restored[section]), section).toEqual(byId(backup[section]));
    }
  }, 120_000);

  it("brings back prescriptions on an invoice and closed treatment plans", async () => {
    const { id, staff, client, patient, plan, revision } = await planClinic(
      "Synthetic treatment plan clinic",
    );
    const [prescription, invoice] = [randomUUID(), randomUUID()];
    const [closedPlan, openPlan] = [randomUUID(), randomUUID()];
    await clinic.owner.unsafe(
      `insert into prescriptions (id, practice_id, patient_id, medication_name, dosage, frequency, prescribed_by, start_date)
         values ('${prescription}', '${id}', '${patient}', 'Synthetic medicine', '1 tablet', 'daily', '${staff}', '2026-12-01');
       insert into prescription_events (practice_id, prescription_id, patient_id, event_type, status_after, refills_after, actor_id, actor_name)
         values ('${id}', '${prescription}', '${patient}', 'created', 'active', 0, '${staff}', 'Synthetic vet');
       insert into invoices (id, practice_id, client_id, patient_id, status, subtotal, tax, total)
         values ('${invoice}', '${id}', '${client}', '${patient}', 'draft', 12, 0, 12);
       insert into invoice_items (invoice_id, description, unit_price, total, item_type, source_prescription_id)
         values ('${invoice}', 'Synthetic medicine', 12, 12, 'product', '${prescription}');
       ${plan(closedPlan)}
       ${plan(openPlan)}
       ${revision(closedPlan, 1, 50)}
       ${revision(closedPlan, 2, 40)}
       ${revision(openPlan, 1, 30)}
       update visit_treatment_plans set status = 'completed', updated_at = '2026-12-02T10:00:00Z'
         where id = '${closedPlan}';`,
    );
    const saved = await readBackup(id);
    expect(saved.counts).toMatchObject({
      prescriptions: 1,
      invoiceItems: 1,
      visitTreatmentPlans: 2,
      visitTreatmentPlanRevisions: 3,
      visitTreatmentPlanRevisionLines: 3,
    });
    await emptyDatabase();
    await newPractice("Synthetic treatment plan clinic", id);
    const shuffled = structuredClone(saved);
    shuffled.visitTreatmentPlanRevisions.reverse();
    await restore(id, shuffled);
    const restored = await readBackup(id);
    for (const section of [
      "prescriptions",
      "invoiceItems",
      "visitTreatmentPlans",
      "visitTreatmentPlanRevisions",
      "visitTreatmentPlanRevisionLines",
    ] as const) {
      expect(byId(restored[section]), section).toEqual(byId(saved[section]));
    }
  }, 60_000);

  it("brings back a client's signed answer to a treatment plan", async () => {
    const { id, staff, patient, plan, revision } = await planClinic(
      "Synthetic signed plan clinic",
    );
    const [planId, revisionId, response, consent, file] = Array.from(
      { length: 5 },
      () => randomUUID(),
    );
    const fileKey = `${id}/consents/${file}.pdf`;
    const pdfSha256 = "c".repeat(64);
    const signature = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
      "base64",
    );
    const signatureSha256 = createHash("sha256").update(signature).digest("hex");
    const signedAt = "2026-12-02T10:00:00.123Z";
    const answerSha256 = `compute_visit_treatment_plan_response_sha256('${id}', '${planId}', '${revisionId}', '${response}')`;
    await clinic.owner.unsafe(
      `${plan(planId)}
       ${revision(planId, 1, 50, revisionId)}
       insert into visit_treatment_plan_response_lines
           (practice_id, response_id, revision_id, revision_line_id, decision, accepted_quantity)
         select practice_id, '${response}', revision_id, id, 'accepted', offered_quantity
         from visit_treatment_plan_revision_lines where revision_id = '${revisionId}';
       -- The signing page saves these two together with the PDF.
       set local session_replication_role = replica;
       insert into files
           (id, practice_id, uploaded_by, file_name, file_key, file_url, mime_type, file_size_bytes,
            checksum_sha256, category, source, idempotency_key, entity_type, entity_id, patient_id,
            storage_status, storage_verified_at)
         values ('${file}', '${id}', '${staff}', 'Signed plan.pdf', '${fileKey}', '/api/files/${fileKey}',
            'application/pdf', 1234, '${pdfSha256}', 'consents', 'consent_signature', '${consent}',
            'patient', '${patient}', '${patient}', 'available', '${signedAt}');
       insert into consent_requests
           (id, practice_id, patient_id, created_by, expires_at, title, body_text, status, signer_name,
            signed_at, signature_png_bytes, signature_sha256, signature_method, signer_attestation_version,
            document_render_version, file_id, signed_file_key, signed_file_checksum_sha256, signed_file_size_bytes)
         values ('${consent}', '${id}', '${patient}', '${staff}', '2026-12-03T10:00:00Z', 'Synthetic plan',
            'Treatment plan response SHA-256: ' || ${answerSha256}, 'signed', 'Synthetic Owner',
            '${signedAt}', '\\x${signature.toString("hex")}', '${signatureSha256}', 'drawn', 'owner-authority-v1',
            'consent-pdf-v2', '${file}', '${fileKey}', '${pdfSha256}', 1234);
       set local session_replication_role = default;
       insert into visit_treatment_plan_responses
           (id, practice_id, plan_id, revision_id, consent_request_id, signed_file_id, signature_sha256,
            signed_document_sha256, signer_name, decided_at, operation_id, operation_payload_hash, response_sha256)
         values ('${response}', '${id}', '${planId}', '${revisionId}', '${consent}', '${file}', '${signatureSha256}',
            '${pdfSha256}', 'Synthetic Owner', '${signedAt}', gen_random_uuid(), repeat('d', 64), ${answerSha256});
       update visit_treatment_plans set status = 'completed' where id = '${planId}';`,
    );
    const saved = await readBackup(id);
    expect(saved.counts).toMatchObject({
      files: 1,
      signedConsentEvidence: 1,
      visitTreatmentPlanResponses: 1,
      visitTreatmentPlanResponseLines: 1,
    });

    await emptyDatabase();
    await newPractice("Synthetic signed plan clinic", id);
    // Only the owner can bring back signed forms, as the recovery command does.
    await withTenant(clinic.ownerDb, id, (tx) =>
      restorePracticeData(tx, id, saved, {
        recoveryHoldDb: clinic.db,
        allowOwnerLegalEvidenceRestore: true,
      }),
    );
    const restored = await readBackup(id);
    for (const section of [
      "files",
      "signedConsentEvidence",
      "visitTreatmentPlans",
      "visitTreatmentPlanResponses",
      "visitTreatmentPlanResponseLines",
    ] as const) {
      expect(byId(restored[section]), section).toEqual(byId(saved[section]));
    }
    // The PDF itself still has to be found in storage, like every other file.
    const [pdf] = await clinic.ownerDb
      .select({
        status: schema.files.storageStatus,
        verifiedAt: schema.files.storageVerifiedAt,
      })
      .from(schema.files);
    expect(pdf).toEqual({ status: "unverified", verifiedAt: null });
  }, 60_000);

  it("refuses a backup that points at another clinic's records", async () => {
    const [target, other] = [
      await newPractice("Synthetic target clinic"),
      await newPractice("Synthetic other clinic"),
    ];
    const [location] = await clinic.ownerDb
      .insert(schema.locations)
      .values({ practiceId: other, name: "Other", isPrimary: true })
      .returning();
    const [client] = await clinic.ownerDb
      .insert(schema.clients)
      .values({ practiceId: other, firstName: "Other", lastName: "Owner" })
      .returning();
    const [appointment] = await clinic.ownerDb
      .insert(schema.appointments)
      .values({
        practiceId: other,
        clientId: client!.id,
        locationId: location!.id,
        startTime: new Date("2026-12-03T15:00:00.000Z"),
        endTime: new Date("2026-12-03T15:30:00.000Z"),
      })
      .returning();
    const empty = await readBackup(target);
    // The other clinic's row is listed too, so the file is complete by itself.
    type Rows = Partial<Record<PracticeExportSection, object[]>>;
    const withRows = (rows: Rows) => {
      const data = structuredClone(empty);
      for (const [section, added] of Object.entries(rows)) {
        data[section as PracticeExportSection].push(
          ...JSON.parse(JSON.stringify(added)),
        );
        data.counts[section] = data[section as PracticeExportSection].length;
      }
      return data;
    };
    const id = () => ({ id: randomUUID(), practiceId: target });

    const refused: [PracticeExportSection, Rows][] = [
      [
        "locationMessaging",
        {
          locations: [{ ...location, practiceId: target }],
          locationMessaging: [{ ...id(), locationId: location!.id }],
        },
      ],
      [
        "patients",
        {
          clients: [{ ...client, practiceId: target }],
          patients: [
            { ...id(), clientId: client!.id, name: "Pet", species: "canine" },
          ],
        },
      ],
      [
        "visitCloseouts",
        {
          clients: [{ ...client, practiceId: target }],
          locations: [{ ...location, practiceId: target }],
          appointments: [{ ...appointment, practiceId: target }],
          visitCloseouts: [{ ...id(), appointmentId: appointment!.id }],
        },
      ],
    ];
    for (const [section, rows] of refused) {
      await expect(restore(target, withRows(rows)), section).rejects.toThrow(
        `This backup's ${section} refer to records of another clinic.`,
      );
    }
    for (const table of [
      schema.locationMessaging,
      schema.patients,
      schema.visitCloseouts,
    ]) {
      const rows = await clinic.ownerDb
        .select({ id: table.id })
        .from(table)
        .where(eq(table.practiceId, target));
      expect(rows).toEqual([]);
    }

    // A message key names the clinic or appointment it belongs to.
    const ownLocation = { ...id(), name: "Main", isPrimary: true };
    const ownAppointment = {
      ...id(),
      locationId: ownLocation.id,
      startTime: "2026-12-03T15:00:00.000Z",
      endTime: "2026-12-03T15:30:00.000Z",
    };
    const message = (dedupeKey: string) => ({
      ...id(),
      channel: "email",
      direction: "outbound",
      dedupeKey,
    });
    const keys = {
      own: `lc:nps:v1:${target}:1`,
      ownVisit: `reminder:appointment:${ownAppointment.id}:2026-12-03`,
      unnamed: "synthetic-provider:inbound:message-1",
      // The provider's own message id, which happens to look like a record id.
      received: inboundSmsDedupeKey("telnyx", randomUUID())!,
      otherClinic: `lc:nps:v1:${other}:1`,
      otherVisit: `reminder:appointment:${appointment!.id}:2026-12-03`,
    };
    await restore(
      target,
      withRows({
        locations: [ownLocation],
        appointments: [ownAppointment],
        communications: Object.values(keys).map(message),
      }),
    );
    const restored = await clinic.ownerDb
      .select({ dedupeKey: schema.communications.dedupeKey })
      .from(schema.communications)
      .where(eq(schema.communications.practiceId, target));
    expect(restored).toHaveLength(6);
    expect(restored.flatMap((row) => row.dedupeKey ?? []).sort()).toEqual(
      [keys.own, keys.ownVisit, keys.unnamed, keys.received].sort(),
    );
  }, 60_000);

  it("imports a client file with as many rows as an import allows", async () => {
    const id = await newPractice("Synthetic importing clinic");
    const [admin] = await clinic.ownerDb
      .insert(schema.users)
      .values({
        practiceId: id,
        name: "Synthetic admin",
        email: "importer@example.invalid",
        role: "admin",
        passwordHash: "synthetic-not-a-login",
      })
      .returning();
    const context: TRPCContext = {
      db: clinic.db,
      session: { expires: "2099-01-01", user: admin! },
    } as never;
    const { dataRouter } = await import("../routers/data");
    const caller = dataRouter.createCaller(context);
    const csv = [
      "First Name,Last Name,Email",
      ...Array.from(
        { length: IMPORT_MAX_ROWS },
        (_, index) => `Owner,${index},imported-${index}@example.invalid`,
      ),
    ].join("\n");
    const input = { csv, migrationProtocol: "reviewed-v1" as const };
    const preview = await caller.importClientsCsv({ ...input, dryRun: true });
    if (!("previewToken" in preview)) throw new Error("Expected a preview");
    expect(preview).toMatchObject({ willInsert: IMPORT_MAX_ROWS, errors: [] });
    const imported = await caller.importClientsCsv({
      ...input,
      previewToken: preview.previewToken,
    });
    expect(imported).toMatchObject({ imported: IMPORT_MAX_ROWS });
    expect(
      await clinic.ownerDb.$count(
        schema.clients,
        eq(schema.clients.practiceId, id),
      ),
    ).toBe(IMPORT_MAX_ROWS);
  }, 60_000);
});
