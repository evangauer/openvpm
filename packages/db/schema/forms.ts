import {
  pgTable,
  uuid,
  varchar,
  integer,
  jsonb,
  text,
  timestamp,
  index,
  uniqueIndex,
  foreignKey,
  check,
} from "drizzle-orm/pg-core";
import { relations, sql } from "drizzle-orm";
import { baseColumns } from "./common";
import { practices } from "./practices";
import { users } from "./users";
import { clients } from "./clients";
import { appointments } from "./scheduling";
import { files } from "./files";

/**
 * Visit forms a practice builds and owners answer online without signing in
 * (apps/web/lib/forms). `definition` holds the questions as validated by
 * FormSchema; `revision` advances on every saved edit so a submission names
 * exactly what the owner was asked.
 */
export const forms = pgTable(
  "forms",
  {
    ...baseColumns(),
    practiceId: uuid("practice_id")
      .notNull()
      .references(() => practices.id),
    name: varchar("name", { length: 120 }).notNull(),
    /** "link": its own public page. "booking": a booking page's intake. */
    use: varchar("use", { length: 16 }).notNull().default("link"),
    status: varchar("status", { length: 16 }).notNull().default("draft"),
    definition: jsonb("definition").notNull(),
    revision: integer("revision").notNull().default(1),
    /** Set on first publish; the public link never changes afterwards. */
    linkId: varchar("link_id", { length: 64 }),
    publishedAt: timestamp("published_at", { withTimezone: true }),
    /** The starter form this was copied from, if any. */
    templateKey: varchar("template_key", { length: 64 }),
    createdBy: uuid("created_by").references(() => users.id),
  },
  (table) => ({
    practiceIdUq: uniqueIndex("forms_practice_id_uq").on(table.practiceId, table.id),
    linkIdUq: uniqueIndex("forms_link_id_uq")
      .on(table.linkId)
      .where(sql`${table.linkId} is not null`),
    practiceIdx: index("forms_practice_idx").on(table.practiceId, table.deletedAt),
    creatorTenantFk: foreignKey({
      columns: [table.practiceId, table.createdBy],
      foreignColumns: [users.practiceId, users.id],
      name: "forms_creator_tenant_fk",
    }),
    useCheck: check("forms_use_check", sql`${table.use} in ('link', 'booking')`),
    statusCheck: check(
      "forms_status_check",
      sql`${table.status} in ('draft', 'published', 'paused')`,
    ),
    revisionCheck: check("forms_revision_check", sql`${table.revision} >= 1`),
    linkIdFormatCheck: check(
      "forms_link_id_format_check",
      sql`${table.linkId} is null or ${table.linkId} ~ '^[a-z0-9][a-z0-9-]{4,62}[a-z0-9]$'`,
    ),
    publishedLinkCheck: check(
      "forms_published_link_check",
      sql`${table.status} = 'draft' or (${table.linkId} is not null and ${table.publishedAt} is not null)`,
    ),
  }),
);

/**
 * What an owner sent. The questions are stored as asked beside the answers
 * (`sections`), so a submission reads the same after its form is edited or
 * retired. Booking-page intake answers are saved here too, already attached
 * to the appointment they arrived with.
 */
export const formSubmissions = pgTable(
  "form_submissions",
  {
    ...baseColumns(),
    practiceId: uuid("practice_id")
      .notNull()
      .references(() => practices.id),
    /** Null for a booking page still using its original intake fields. */
    formId: uuid("form_id").references(() => forms.id),
    formName: varchar("form_name", { length: 120 }).notNull(),
    formRevision: integer("form_revision").notNull(),
    source: varchar("source", { length: 16 }).notNull(),
    /** Chosen by the owner's page, so a retried send is saved once. */
    requestId: uuid("request_id").notNull(),
    /** A fingerprint of what was sent; a retry with other answers is refused. */
    digest: varchar("digest", { length: 64 }).notNull(),
    /** First name, last name, email and phone from a link form's contact section. */
    contact: jsonb("contact"),
    sections: jsonb("sections").notNull(),
    status: varchar("status", { length: 16 }).notNull().default("new"),
    /** The client the submission was filed to (or booked as). */
    clientId: uuid("client_id").references(() => clients.id),
    /** Patients created or matched when filing, in the order the owner listed them. */
    patientIds: jsonb("patient_ids").notNull().default([]),
    appointmentId: uuid("appointment_id").references(() => appointments.id),
    filedAt: timestamp("filed_at", { withTimezone: true }),
    filedBy: uuid("filed_by").references(() => users.id),
    dismissReason: text("dismiss_reason"),
    submittedAt: timestamp("submitted_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    practiceIdUq: uniqueIndex("form_submissions_practice_id_uq").on(table.practiceId, table.id),
    requestUq: uniqueIndex("form_submissions_request_uq").on(table.practiceId, table.requestId),
    inboxIdx: index("form_submissions_inbox_idx").on(
      table.practiceId,
      table.status,
      table.deletedAt,
      table.submittedAt,
    ),
    formIdx: index("form_submissions_form_idx").on(table.practiceId, table.formId),
    clientIdx: index("form_submissions_client_idx").on(table.practiceId, table.clientId),
    appointmentIdx: index("form_submissions_appointment_idx").on(table.appointmentId),
    formTenantFk: foreignKey({
      columns: [table.practiceId, table.formId],
      foreignColumns: [forms.practiceId, forms.id],
      name: "form_submissions_form_tenant_fk",
    }),
    clientTenantFk: foreignKey({
      columns: [table.practiceId, table.clientId],
      foreignColumns: [clients.practiceId, clients.id],
      name: "form_submissions_client_tenant_fk",
    }),
    appointmentTenantFk: foreignKey({
      columns: [table.practiceId, table.appointmentId],
      foreignColumns: [appointments.practiceId, appointments.id],
      name: "form_submissions_appointment_tenant_fk",
    }),
    filerTenantFk: foreignKey({
      columns: [table.practiceId, table.filedBy],
      foreignColumns: [users.practiceId, users.id],
      name: "form_submissions_filer_tenant_fk",
    }),
    sourceCheck: check(
      "form_submissions_source_check",
      sql`${table.source} in ('link', 'booking', 'paper')`,
    ),
    statusCheck: check(
      "form_submissions_status_check",
      sql`${table.status} in ('new', 'filed', 'dismissed')`,
    ),
    digestFormatCheck: check(
      "form_submissions_digest_format_check",
      sql`${table.digest} ~ '^[0-9a-f]{64}$'`,
    ),
    filedCheck: check(
      "form_submissions_filed_check",
      sql`${table.status} <> 'filed' or ${table.clientId} is not null`,
    ),
  }),
);

/**
 * A file attached to a form: a document an owner uploaded with their answers,
 * or the photo or scan of a filled-in paper form. It waits in private storage
 * under `<practice>/form-uploads/` until staff file the submission, when it is
 * copied into the patient's documents (`fileId`). An upload no submission
 * claimed (`submissionId` null) is never shown to anyone.
 */
export const formUploads = pgTable(
  "form_uploads",
  {
    ...baseColumns(),
    practiceId: uuid("practice_id")
      .notNull()
      .references(() => practices.id),
    formId: uuid("form_id")
      .notNull()
      .references(() => forms.id),
    /** "owner": sent with a form. "paper": a scan staff added. */
    source: varchar("source", { length: 16 }).notNull(),
    storageKey: varchar("storage_key", { length: 512 }).notNull(),
    fileName: varchar("file_name", { length: 255 }).notNull(),
    mimeType: varchar("mime_type", { length: 128 }).notNull(),
    bytes: integer("bytes").notNull(),
    sha256: varchar("sha256", { length: 64 }).notNull(),
    submissionId: uuid("submission_id").references(() => formSubmissions.id),
    /** The patient document this upload became when its submission was filed. */
    fileId: uuid("file_id").references(() => files.id),
    /** Staff member who added a paper scan. */
    createdBy: uuid("created_by").references(() => users.id),
  },
  (table) => ({
    practiceIdUq: uniqueIndex("form_uploads_practice_id_uq").on(table.practiceId, table.id),
    storageKeyUq: uniqueIndex("form_uploads_storage_key_uq").on(table.storageKey),
    submissionIdx: index("form_uploads_submission_idx").on(table.practiceId, table.submissionId),
    unclaimedIdx: index("form_uploads_unclaimed_idx")
      .on(table.createdAt)
      .where(sql`${table.submissionId} is null and ${table.deletedAt} is null`),
    formTenantFk: foreignKey({
      columns: [table.practiceId, table.formId],
      foreignColumns: [forms.practiceId, forms.id],
      name: "form_uploads_form_tenant_fk",
    }),
    submissionTenantFk: foreignKey({
      columns: [table.practiceId, table.submissionId],
      foreignColumns: [formSubmissions.practiceId, formSubmissions.id],
      name: "form_uploads_submission_tenant_fk",
    }),
    fileTenantFk: foreignKey({
      columns: [table.practiceId, table.fileId],
      foreignColumns: [files.practiceId, files.id],
      name: "form_uploads_file_tenant_fk",
    }),
    creatorTenantFk: foreignKey({
      columns: [table.practiceId, table.createdBy],
      foreignColumns: [users.practiceId, users.id],
      name: "form_uploads_creator_tenant_fk",
    }),
    sourceCheck: check("form_uploads_source_check", sql`${table.source} in ('owner', 'paper')`),
    bytesCheck: check("form_uploads_bytes_check", sql`${table.bytes} > 0`),
    sha256FormatCheck: check("form_uploads_sha256_format_check", sql`${table.sha256} ~ '^[0-9a-f]{64}$'`),
    storageKeyCheck: check(
      "form_uploads_storage_key_check",
      sql`${table.storageKey} = ${table.practiceId}::text || '/form-uploads/' || ${table.id}::text`,
    ),
  }),
);

export const formsRelations = relations(forms, ({ one, many }) => ({
  practice: one(practices, { fields: [forms.practiceId], references: [practices.id] }),
  submissions: many(formSubmissions),
}));

export const formSubmissionsRelations = relations(formSubmissions, ({ one }) => ({
  form: one(forms, { fields: [formSubmissions.formId], references: [forms.id] }),
  client: one(clients, { fields: [formSubmissions.clientId], references: [clients.id] }),
  appointment: one(appointments, {
    fields: [formSubmissions.appointmentId],
    references: [appointments.id],
  }),
}));
