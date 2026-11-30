CREATE TABLE "owner_document_shares" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"practice_id" uuid NOT NULL,
	"client_id" uuid NOT NULL,
	"patient_id" uuid NOT NULL,
	"appointment_id" uuid,
	"closeout_id" uuid,
	"file_id" uuid,
	"kind" varchar(20) NOT NULL,
	"title" varchar(255) NOT NULL,
	"version" integer NOT NULL,
	"operation_id" uuid NOT NULL,
	"previous_share_id" uuid,
	"source_finalized_at" timestamp with time zone,
	"snapshot" jsonb,
	"content_hash" varchar(64) NOT NULL,
	"file_key" varchar(512),
	"file_name" varchar(255),
	"mime_type" varchar(128),
	"file_checksum" varchar(64),
	"file_size_bytes" integer,
	"file_version_id" varchar(255),
	"published_at" timestamp with time zone DEFAULT now() NOT NULL,
	"published_by" uuid NOT NULL,
	"publisher_name" varchar(255) NOT NULL,
	"revoked_at" timestamp with time zone,
	"revoked_by" uuid,
	"revoke_reason" text,
	CONSTRAINT "owner_document_shares_practice_id_uq" UNIQUE("practice_id","id"),
	CONSTRAINT "owner_document_shares_version_check" CHECK ("owner_document_shares"."version" > 0 and length(btrim("owner_document_shares"."title")) > 0 and "owner_document_shares"."content_hash" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "owner_document_shares_kind_check" CHECK (("owner_document_shares"."kind" = 'aftercare' and "owner_document_shares"."closeout_id" is not null and "owner_document_shares"."appointment_id" is not null and "owner_document_shares"."source_finalized_at" is not null and "owner_document_shares"."snapshot" is not null and "owner_document_shares"."file_id" is null and "owner_document_shares"."file_key" is null and "owner_document_shares"."file_checksum" is null and "owner_document_shares"."file_version_id" is null and "owner_document_shares"."file_name" is null and "owner_document_shares"."mime_type" is null and "owner_document_shares"."file_size_bytes" is null) or ("owner_document_shares"."kind" = 'document' and "owner_document_shares"."file_id" is not null and "owner_document_shares"."closeout_id" is null and "owner_document_shares"."source_finalized_at" is null and "owner_document_shares"."snapshot" is null and "owner_document_shares"."file_key" is not null and "owner_document_shares"."file_name" is not null and "owner_document_shares"."mime_type" is not null and "owner_document_shares"."file_checksum" is not null and "owner_document_shares"."file_size_bytes" is not null and "owner_document_shares"."file_checksum" ~ '^[0-9a-f]{64}$' and "owner_document_shares"."file_size_bytes" > 0)),
	CONSTRAINT "owner_document_shares_revocation_check" CHECK (("owner_document_shares"."revoked_at" is null and "owner_document_shares"."revoked_by" is null and "owner_document_shares"."revoke_reason" is null) or ("owner_document_shares"."revoked_at" is not null and "owner_document_shares"."revoke_reason" is not null and "owner_document_shares"."revoked_at" >= "owner_document_shares"."published_at" and "owner_document_shares"."revoked_by" is not null and length(btrim("owner_document_shares"."revoke_reason")) >= 5 and length("owner_document_shares"."revoke_reason") <= 2000))
);
--> statement-breakpoint
ALTER TABLE "owner_document_shares" ADD CONSTRAINT "owner_document_shares_practice_id_practices_id_fk" FOREIGN KEY ("practice_id") REFERENCES "public"."practices"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "owner_document_shares" ADD CONSTRAINT "owner_document_shares_patient_fk" FOREIGN KEY ("practice_id","patient_id","client_id") REFERENCES "public"."patients"("practice_id","id","client_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "owner_document_shares" ADD CONSTRAINT "owner_document_shares_appointment_fk" FOREIGN KEY ("practice_id","appointment_id","patient_id","client_id") REFERENCES "public"."appointments"("practice_id","id","patient_id","client_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "owner_document_shares" ADD CONSTRAINT "owner_document_shares_closeout_fk" FOREIGN KEY ("practice_id","closeout_id","appointment_id") REFERENCES "public"."visit_closeouts"("practice_id","id","appointment_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "owner_document_shares" ADD CONSTRAINT "owner_document_shares_file_fk" FOREIGN KEY ("practice_id","file_id","patient_id") REFERENCES "public"."files"("practice_id","id","patient_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "owner_document_shares" ADD CONSTRAINT "owner_document_shares_publisher_fk" FOREIGN KEY ("practice_id","published_by") REFERENCES "public"."users"("practice_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "owner_document_shares" ADD CONSTRAINT "owner_document_shares_revoker_fk" FOREIGN KEY ("practice_id","revoked_by") REFERENCES "public"."users"("practice_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "owner_document_shares" ADD CONSTRAINT "owner_document_shares_previous_fk" FOREIGN KEY ("practice_id","previous_share_id") REFERENCES "public"."owner_document_shares"("practice_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "owner_document_shares_operation_uq" ON "owner_document_shares" USING btree ("practice_id","operation_id");--> statement-breakpoint
CREATE UNIQUE INDEX "owner_document_shares_aftercare_version_uq" ON "owner_document_shares" USING btree ("practice_id","closeout_id","version") WHERE "owner_document_shares"."kind" = 'aftercare';--> statement-breakpoint
CREATE UNIQUE INDEX "owner_document_shares_file_version_uq" ON "owner_document_shares" USING btree ("practice_id","file_id","version") WHERE "owner_document_shares"."kind" = 'document';--> statement-breakpoint
CREATE INDEX "owner_document_shares_owner_idx" ON "owner_document_shares" USING btree ("practice_id","client_id","patient_id","published_at");