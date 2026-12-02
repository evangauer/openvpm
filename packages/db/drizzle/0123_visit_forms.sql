SET LOCAL lock_timeout = '5s';--> statement-breakpoint
CREATE TABLE "form_submissions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"deleted_at" timestamp with time zone,
	"practice_id" uuid NOT NULL,
	"form_id" uuid,
	"form_name" varchar(120) NOT NULL,
	"form_revision" integer NOT NULL,
	"source" varchar(16) NOT NULL,
	"request_id" uuid NOT NULL,
	"digest" varchar(64) NOT NULL,
	"contact" jsonb,
	"sections" jsonb NOT NULL,
	"status" varchar(16) DEFAULT 'new' NOT NULL,
	"client_id" uuid,
	"patient_ids" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"appointment_id" uuid,
	"filed_at" timestamp with time zone,
	"filed_by" uuid,
	"dismiss_reason" text,
	"submitted_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "form_submissions_source_check" CHECK ("form_submissions"."source" in ('link', 'booking', 'paper')),
	CONSTRAINT "form_submissions_status_check" CHECK ("form_submissions"."status" in ('new', 'filed', 'dismissed')),
	CONSTRAINT "form_submissions_digest_format_check" CHECK ("form_submissions"."digest" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "form_submissions_filed_check" CHECK ("form_submissions"."status" <> 'filed' or "form_submissions"."client_id" is not null)
);
--> statement-breakpoint
CREATE TABLE "form_uploads" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"deleted_at" timestamp with time zone,
	"practice_id" uuid NOT NULL,
	"form_id" uuid NOT NULL,
	"source" varchar(16) NOT NULL,
	"storage_key" varchar(512) NOT NULL,
	"file_name" varchar(255) NOT NULL,
	"mime_type" varchar(128) NOT NULL,
	"bytes" integer NOT NULL,
	"sha256" varchar(64) NOT NULL,
	"submission_id" uuid,
	"file_id" uuid,
	"created_by" uuid,
	CONSTRAINT "form_uploads_source_check" CHECK ("form_uploads"."source" in ('owner', 'paper')),
	CONSTRAINT "form_uploads_bytes_check" CHECK ("form_uploads"."bytes" > 0),
	CONSTRAINT "form_uploads_sha256_format_check" CHECK ("form_uploads"."sha256" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "form_uploads_storage_key_check" CHECK ("form_uploads"."storage_key" = "form_uploads"."practice_id"::text || '/form-uploads/' || "form_uploads"."id"::text)
);
--> statement-breakpoint
CREATE TABLE "forms" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"deleted_at" timestamp with time zone,
	"practice_id" uuid NOT NULL,
	"name" varchar(120) NOT NULL,
	"use" varchar(16) DEFAULT 'link' NOT NULL,
	"status" varchar(16) DEFAULT 'draft' NOT NULL,
	"definition" jsonb NOT NULL,
	"revision" integer DEFAULT 1 NOT NULL,
	"link_id" varchar(64),
	"published_at" timestamp with time zone,
	"template_key" varchar(64),
	"created_by" uuid,
	CONSTRAINT "forms_use_check" CHECK ("forms"."use" in ('link', 'booking')),
	CONSTRAINT "forms_status_check" CHECK ("forms"."status" in ('draft', 'published', 'paused')),
	CONSTRAINT "forms_revision_check" CHECK ("forms"."revision" >= 1),
	CONSTRAINT "forms_link_id_format_check" CHECK ("forms"."link_id" is null or "forms"."link_id" ~ '^[a-z0-9][a-z0-9-]{4,62}[a-z0-9]$'),
	CONSTRAINT "forms_published_link_check" CHECK ("forms"."status" = 'draft' or ("forms"."link_id" is not null and "forms"."published_at" is not null))
);
--> statement-breakpoint
CREATE UNIQUE INDEX "form_submissions_practice_id_uq" ON "form_submissions" USING btree ("practice_id","id");--> statement-breakpoint
CREATE UNIQUE INDEX "form_uploads_practice_id_uq" ON "form_uploads" USING btree ("practice_id","id");--> statement-breakpoint
CREATE UNIQUE INDEX "forms_practice_id_uq" ON "forms" USING btree ("practice_id","id");--> statement-breakpoint
ALTER TABLE "form_submissions" ADD CONSTRAINT "form_submissions_practice_id_practices_id_fk" FOREIGN KEY ("practice_id") REFERENCES "public"."practices"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "form_submissions" ADD CONSTRAINT "form_submissions_form_id_forms_id_fk" FOREIGN KEY ("form_id") REFERENCES "public"."forms"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "form_submissions" ADD CONSTRAINT "form_submissions_client_id_clients_id_fk" FOREIGN KEY ("client_id") REFERENCES "public"."clients"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "form_submissions" ADD CONSTRAINT "form_submissions_appointment_id_appointments_id_fk" FOREIGN KEY ("appointment_id") REFERENCES "public"."appointments"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "form_submissions" ADD CONSTRAINT "form_submissions_filed_by_users_id_fk" FOREIGN KEY ("filed_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "form_submissions" ADD CONSTRAINT "form_submissions_form_tenant_fk" FOREIGN KEY ("practice_id","form_id") REFERENCES "public"."forms"("practice_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "form_submissions" ADD CONSTRAINT "form_submissions_client_tenant_fk" FOREIGN KEY ("practice_id","client_id") REFERENCES "public"."clients"("practice_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "form_submissions" ADD CONSTRAINT "form_submissions_appointment_tenant_fk" FOREIGN KEY ("practice_id","appointment_id") REFERENCES "public"."appointments"("practice_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "form_submissions" ADD CONSTRAINT "form_submissions_filer_tenant_fk" FOREIGN KEY ("practice_id","filed_by") REFERENCES "public"."users"("practice_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "form_uploads" ADD CONSTRAINT "form_uploads_practice_id_practices_id_fk" FOREIGN KEY ("practice_id") REFERENCES "public"."practices"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "form_uploads" ADD CONSTRAINT "form_uploads_form_id_forms_id_fk" FOREIGN KEY ("form_id") REFERENCES "public"."forms"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "form_uploads" ADD CONSTRAINT "form_uploads_submission_id_form_submissions_id_fk" FOREIGN KEY ("submission_id") REFERENCES "public"."form_submissions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "form_uploads" ADD CONSTRAINT "form_uploads_file_id_files_id_fk" FOREIGN KEY ("file_id") REFERENCES "public"."files"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "form_uploads" ADD CONSTRAINT "form_uploads_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "form_uploads" ADD CONSTRAINT "form_uploads_form_tenant_fk" FOREIGN KEY ("practice_id","form_id") REFERENCES "public"."forms"("practice_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "form_uploads" ADD CONSTRAINT "form_uploads_submission_tenant_fk" FOREIGN KEY ("practice_id","submission_id") REFERENCES "public"."form_submissions"("practice_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "form_uploads" ADD CONSTRAINT "form_uploads_file_tenant_fk" FOREIGN KEY ("practice_id","file_id") REFERENCES "public"."files"("practice_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "form_uploads" ADD CONSTRAINT "form_uploads_creator_tenant_fk" FOREIGN KEY ("practice_id","created_by") REFERENCES "public"."users"("practice_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "forms" ADD CONSTRAINT "forms_practice_id_practices_id_fk" FOREIGN KEY ("practice_id") REFERENCES "public"."practices"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "forms" ADD CONSTRAINT "forms_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "forms" ADD CONSTRAINT "forms_creator_tenant_fk" FOREIGN KEY ("practice_id","created_by") REFERENCES "public"."users"("practice_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "form_submissions_request_uq" ON "form_submissions" USING btree ("practice_id","request_id");--> statement-breakpoint
CREATE INDEX "form_submissions_inbox_idx" ON "form_submissions" USING btree ("practice_id","status","deleted_at","submitted_at");--> statement-breakpoint
CREATE INDEX "form_submissions_form_idx" ON "form_submissions" USING btree ("practice_id","form_id");--> statement-breakpoint
CREATE INDEX "form_submissions_client_idx" ON "form_submissions" USING btree ("practice_id","client_id");--> statement-breakpoint
CREATE INDEX "form_submissions_appointment_idx" ON "form_submissions" USING btree ("appointment_id");--> statement-breakpoint
CREATE UNIQUE INDEX "form_uploads_storage_key_uq" ON "form_uploads" USING btree ("storage_key");--> statement-breakpoint
CREATE INDEX "form_uploads_submission_idx" ON "form_uploads" USING btree ("practice_id","submission_id");--> statement-breakpoint
CREATE INDEX "form_uploads_unclaimed_idx" ON "form_uploads" USING btree ("created_at") WHERE "form_uploads"."submission_id" is null and "form_uploads"."deleted_at" is null;--> statement-breakpoint
CREATE UNIQUE INDEX "forms_link_id_uq" ON "forms" USING btree ("link_id") WHERE "forms"."link_id" is not null;--> statement-breakpoint
CREATE INDEX "forms_practice_idx" ON "forms" USING btree ("practice_id","deleted_at");
--> statement-breakpoint
ALTER TABLE forms ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_isolation ON forms
USING (coalesce(current_setting('app.rls_bypass', true), '') = 'on' OR practice_id = nullif(current_setting('app.current_practice_id', true), '')::uuid)
WITH CHECK (coalesce(current_setting('app.rls_bypass', true), '') = 'on' OR practice_id = nullif(current_setting('app.current_practice_id', true), '')::uuid);
--> statement-breakpoint
ALTER TABLE form_submissions ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_isolation ON form_submissions
USING (coalesce(current_setting('app.rls_bypass', true), '') = 'on' OR practice_id = nullif(current_setting('app.current_practice_id', true), '')::uuid)
WITH CHECK (coalesce(current_setting('app.rls_bypass', true), '') = 'on' OR practice_id = nullif(current_setting('app.current_practice_id', true), '')::uuid);
--> statement-breakpoint
ALTER TABLE form_uploads ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_isolation ON form_uploads
USING (coalesce(current_setting('app.rls_bypass', true), '') = 'on' OR practice_id = nullif(current_setting('app.current_practice_id', true), '')::uuid)
WITH CHECK (coalesce(current_setting('app.rls_bypass', true), '') = 'on' OR practice_id = nullif(current_setting('app.current_practice_id', true), '')::uuid);
