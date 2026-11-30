import {
  check,
  foreignKey,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
  varchar,
} from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { practices } from "./practices";
import { patients } from "./patients";
import { appointments } from "./scheduling";
import { files } from "./files";
import { users } from "./users";
import { visitCloseouts } from "./visit-closeouts";

export type OwnerAftercareSnapshot = {
  formatVersion: 1;
  practiceName: string;
  practicePhone: string | null;
  practiceEmail: string | null;
  patientName: string;
  species: string;
  clientName: string;
  visitAt: string;
  timezone: string | null;
  clinicalFinalizedAt: string;
  clinicalFinalizerName: string;
  diagnosis: string | null;
  instructions: string[];
  warningSigns: string | null;
  medications: Array<{
    name: string;
    dosage: string;
    frequency: string;
    instructions: string | null;
  }>;
  followUpDate: string | null;
  followUpNotes: string | null;
};

/** Deliberately published evidence. New clinical versions create new rows; revocation is one-way. */
export const ownerDocumentShares = pgTable(
  "owner_document_shares",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    practiceId: uuid("practice_id")
      .notNull()
      .references(() => practices.id),
    clientId: uuid("client_id").notNull(),
    patientId: uuid("patient_id").notNull(),
    appointmentId: uuid("appointment_id"),
    closeoutId: uuid("closeout_id"),
    fileId: uuid("file_id"),
    kind: varchar("kind", { length: 20 })
      .$type<"aftercare" | "document">()
      .notNull(),
    title: varchar("title", { length: 255 }).notNull(),
    version: integer("version").notNull(),
    operationId: uuid("operation_id").notNull(),
    previousShareId: uuid("previous_share_id"),
    sourceFinalizedAt: timestamp("source_finalized_at", { withTimezone: true }),
    snapshot: jsonb("snapshot").$type<OwnerAftercareSnapshot>(),
    contentHash: varchar("content_hash", { length: 64 }).notNull(),
    fileKey: varchar("file_key", { length: 512 }),
    fileName: varchar("file_name", { length: 255 }),
    mimeType: varchar("mime_type", { length: 128 }),
    fileChecksum: varchar("file_checksum", { length: 64 }),
    fileSizeBytes: integer("file_size_bytes"),
    fileVersionId: varchar("file_version_id", { length: 255 }),
    publishedAt: timestamp("published_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    publishedBy: uuid("published_by").notNull(),
    publisherName: varchar("publisher_name", { length: 255 }).notNull(),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    revokedBy: uuid("revoked_by"),
    revokeReason: text("revoke_reason"),
  },
  (t) => ({
    practiceIdUq: unique("owner_document_shares_practice_id_uq").on(
      t.practiceId,
      t.id,
    ),
    operationUq: uniqueIndex("owner_document_shares_operation_uq").on(
      t.practiceId,
      t.operationId,
    ),
    aftercareVersionUq: uniqueIndex(
      "owner_document_shares_aftercare_version_uq",
    )
      .on(t.practiceId, t.closeoutId, t.version)
      .where(sql`${t.kind} = 'aftercare'`),
    fileVersionUq: uniqueIndex("owner_document_shares_file_version_uq")
      .on(t.practiceId, t.fileId, t.version)
      .where(sql`${t.kind} = 'document'`),
    ownerIdx: index("owner_document_shares_owner_idx").on(
      t.practiceId,
      t.clientId,
      t.patientId,
      t.publishedAt,
    ),
    patientFk: foreignKey({
      columns: [t.practiceId, t.patientId, t.clientId],
      foreignColumns: [patients.practiceId, patients.id, patients.clientId],
      name: "owner_document_shares_patient_fk",
    }),
    appointmentFk: foreignKey({
      columns: [t.practiceId, t.appointmentId, t.patientId, t.clientId],
      foreignColumns: [
        appointments.practiceId,
        appointments.id,
        appointments.patientId,
        appointments.clientId,
      ],
      name: "owner_document_shares_appointment_fk",
    }),
    closeoutFk: foreignKey({
      columns: [t.practiceId, t.closeoutId, t.appointmentId],
      foreignColumns: [
        visitCloseouts.practiceId,
        visitCloseouts.id,
        visitCloseouts.appointmentId,
      ],
      name: "owner_document_shares_closeout_fk",
    }),
    fileFk: foreignKey({
      columns: [t.practiceId, t.fileId, t.patientId],
      foreignColumns: [files.practiceId, files.id, files.patientId],
      name: "owner_document_shares_file_fk",
    }),
    publisherFk: foreignKey({
      columns: [t.practiceId, t.publishedBy],
      foreignColumns: [users.practiceId, users.id],
      name: "owner_document_shares_publisher_fk",
    }),
    revokerFk: foreignKey({
      columns: [t.practiceId, t.revokedBy],
      foreignColumns: [users.practiceId, users.id],
      name: "owner_document_shares_revoker_fk",
    }),
    previousFk: foreignKey({
      columns: [t.practiceId, t.previousShareId],
      foreignColumns: [t.practiceId, t.id],
      name: "owner_document_shares_previous_fk",
    }),
    versionCheck: check(
      "owner_document_shares_version_check",
      sql`${t.version} > 0 and length(btrim(${t.title})) > 0 and ${t.contentHash} ~ '^[0-9a-f]{64}$'`,
    ),
    kindCheck: check(
      "owner_document_shares_kind_check",
      sql`(${t.kind} = 'aftercare' and ${t.closeoutId} is not null and ${t.appointmentId} is not null and ${t.sourceFinalizedAt} is not null and ${t.snapshot} is not null and ${t.fileId} is null and ${t.fileKey} is null and ${t.fileChecksum} is null and ${t.fileVersionId} is null and ${t.fileName} is null and ${t.mimeType} is null and ${t.fileSizeBytes} is null) or (${t.kind} = 'document' and ${t.fileId} is not null and ${t.closeoutId} is null and ${t.sourceFinalizedAt} is null and ${t.snapshot} is null and ${t.fileKey} is not null and ${t.fileName} is not null and ${t.mimeType} is not null and ${t.fileChecksum} is not null and ${t.fileSizeBytes} is not null and ${t.fileChecksum} ~ '^[0-9a-f]{64}$' and ${t.fileSizeBytes} > 0)`,
    ),
    revocationCheck: check(
      "owner_document_shares_revocation_check",
      sql`(${t.revokedAt} is null and ${t.revokedBy} is null and ${t.revokeReason} is null) or (${t.revokedAt} is not null and ${t.revokeReason} is not null and ${t.revokedAt} >= ${t.publishedAt} and ${t.revokedBy} is not null and length(btrim(${t.revokeReason})) >= 5 and length(${t.revokeReason}) <= 2000)`,
    ),
  }),
);
