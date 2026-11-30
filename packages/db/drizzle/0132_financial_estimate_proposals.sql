CREATE TABLE "estimate_proposal_decisions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"practice_id" uuid NOT NULL,
	"invoice_id" uuid NOT NULL,
	"revision_id" uuid NOT NULL,
	"content_hash" varchar(64) NOT NULL,
	"client_id" uuid NOT NULL,
	"decision" varchar(16) NOT NULL,
	"source" varchar(20) NOT NULL,
	"owner_name" varchar(600) NOT NULL,
	"decided_at" timestamp with time zone NOT NULL,
	"recorded_at" timestamp with time zone DEFAULT now() NOT NULL,
	"recorded_by" uuid,
	"recorder_name" varchar(300),
	"channel" varchar(20) NOT NULL,
	"portal_session_id" uuid,
	"note" text,
	"operation_id" uuid NOT NULL,
	CONSTRAINT "estimate_decision_identity_uq" UNIQUE("practice_id","invoice_id","id"),
	CONSTRAINT "estimate_decision_shape" CHECK ("estimate_proposal_decisions"."content_hash" ~ '^[0-9a-f]{64}$' and "estimate_proposal_decisions"."decision" in ('accepted','declined') and "estimate_proposal_decisions"."decided_at" <= "estimate_proposal_decisions"."recorded_at" and (("estimate_proposal_decisions"."source"='owner_portal' and "estimate_proposal_decisions"."portal_session_id" is not null and "estimate_proposal_decisions"."recorded_by" is null and "estimate_proposal_decisions"."recorder_name" is null and "estimate_proposal_decisions"."channel"='portal') or ("estimate_proposal_decisions"."source"='staff_recorded' and "estimate_proposal_decisions"."portal_session_id" is null and "estimate_proposal_decisions"."recorded_by" is not null and "estimate_proposal_decisions"."recorder_name" is not null and "estimate_proposal_decisions"."channel" in ('in_person','phone','email','portal'))))
);
--> statement-breakpoint
CREATE TABLE "estimate_proposal_revisions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"practice_id" uuid NOT NULL,
	"invoice_id" uuid NOT NULL,
	"client_id" uuid NOT NULL,
	"patient_id" uuid,
	"appointment_id" uuid,
	"version" integer NOT NULL,
	"previous_revision_id" uuid,
	"operation_id" uuid NOT NULL,
	"snapshot" jsonb NOT NULL,
	"content_hash" varchar(64) NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" uuid NOT NULL,
	"author_name" varchar(300) NOT NULL,
	"published_at" timestamp with time zone,
	"published_by" uuid,
	CONSTRAINT "estimate_revision_identity_uq" UNIQUE("practice_id","invoice_id","id"),
	CONSTRAINT "estimate_revision_shape" CHECK ("estimate_proposal_revisions"."version">0 and "estimate_proposal_revisions"."content_hash" ~ '^[0-9a-f]{64}$' and (("estimate_proposal_revisions"."published_at" is null and "estimate_proposal_revisions"."published_by" is null) or ("estimate_proposal_revisions"."published_at" is not null and "estimate_proposal_revisions"."published_by" is not null and "estimate_proposal_revisions"."published_at" >= "estimate_proposal_revisions"."created_at")))
);
--> statement-breakpoint
ALTER TABLE "invoices" ADD COLUMN "accepted_estimate_revision_id" uuid;--> statement-breakpoint
ALTER TABLE "invoices" ADD COLUMN "accepted_estimate_decision_id" uuid;--> statement-breakpoint
ALTER TABLE "estimate_proposal_decisions" ADD CONSTRAINT "estimate_proposal_decisions_practice_id_practices_id_fk" FOREIGN KEY ("practice_id") REFERENCES "public"."practices"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "estimate_proposal_decisions" ADD CONSTRAINT "estimate_proposal_decisions_client_id_clients_id_fk" FOREIGN KEY ("client_id") REFERENCES "public"."clients"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "estimate_proposal_decisions" ADD CONSTRAINT "estimate_proposal_decisions_recorded_by_users_id_fk" FOREIGN KEY ("recorded_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "estimate_proposal_decisions" ADD CONSTRAINT "estimate_decision_revision_fk" FOREIGN KEY ("practice_id","invoice_id","revision_id") REFERENCES "public"."estimate_proposal_revisions"("practice_id","invoice_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "estimate_proposal_decisions" ADD CONSTRAINT "estimate_decision_client_fk" FOREIGN KEY ("practice_id","client_id") REFERENCES "public"."clients"("practice_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "estimate_proposal_decisions" ADD CONSTRAINT "estimate_decision_recorder_fk" FOREIGN KEY ("practice_id","recorded_by") REFERENCES "public"."users"("practice_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "estimate_proposal_revisions" ADD CONSTRAINT "estimate_proposal_revisions_practice_id_practices_id_fk" FOREIGN KEY ("practice_id") REFERENCES "public"."practices"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "estimate_proposal_revisions" ADD CONSTRAINT "estimate_proposal_revisions_client_id_clients_id_fk" FOREIGN KEY ("client_id") REFERENCES "public"."clients"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "estimate_proposal_revisions" ADD CONSTRAINT "estimate_proposal_revisions_patient_id_patients_id_fk" FOREIGN KEY ("patient_id") REFERENCES "public"."patients"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "estimate_proposal_revisions" ADD CONSTRAINT "estimate_proposal_revisions_appointment_id_appointments_id_fk" FOREIGN KEY ("appointment_id") REFERENCES "public"."appointments"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "estimate_proposal_revisions" ADD CONSTRAINT "estimate_proposal_revisions_previous_revision_id_estimate_proposal_revisions_id_fk" FOREIGN KEY ("previous_revision_id") REFERENCES "public"."estimate_proposal_revisions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "estimate_proposal_revisions" ADD CONSTRAINT "estimate_proposal_revisions_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "estimate_proposal_revisions" ADD CONSTRAINT "estimate_proposal_revisions_published_by_users_id_fk" FOREIGN KEY ("published_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "estimate_proposal_revisions" ADD CONSTRAINT "estimate_revision_invoice_fk" FOREIGN KEY ("practice_id","invoice_id") REFERENCES "public"."invoices"("practice_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "estimate_proposal_revisions" ADD CONSTRAINT "estimate_revision_client_fk" FOREIGN KEY ("practice_id","client_id") REFERENCES "public"."clients"("practice_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "estimate_proposal_revisions" ADD CONSTRAINT "estimate_revision_patient_fk" FOREIGN KEY ("practice_id","patient_id","client_id") REFERENCES "public"."patients"("practice_id","id","client_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "estimate_proposal_revisions" ADD CONSTRAINT "estimate_revision_author_fk" FOREIGN KEY ("practice_id","created_by") REFERENCES "public"."users"("practice_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "estimate_proposal_revisions" ADD CONSTRAINT "estimate_revision_publisher_fk" FOREIGN KEY ("practice_id","published_by") REFERENCES "public"."users"("practice_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "estimate_decision_revision_uq" ON "estimate_proposal_decisions" USING btree ("practice_id","revision_id");--> statement-breakpoint
CREATE UNIQUE INDEX "estimate_decision_operation_uq" ON "estimate_proposal_decisions" USING btree ("practice_id","operation_id");--> statement-breakpoint
CREATE UNIQUE INDEX "estimate_revision_version_uq" ON "estimate_proposal_revisions" USING btree ("practice_id","invoice_id","version");--> statement-breakpoint
CREATE UNIQUE INDEX "estimate_revision_operation_uq" ON "estimate_proposal_revisions" USING btree ("practice_id","operation_id");--> statement-breakpoint
CREATE INDEX "estimate_revision_owner_idx" ON "estimate_proposal_revisions" USING btree ("practice_id","client_id","published_at");--> statement-breakpoint
ALTER TABLE "invoices" ADD CONSTRAINT "invoices_accepted_estimate_revision_id_estimate_proposal_revisions_id_fk" FOREIGN KEY ("accepted_estimate_revision_id") REFERENCES "public"."estimate_proposal_revisions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "invoices" ADD CONSTRAINT "invoices_accepted_estimate_decision_id_estimate_proposal_decisions_id_fk" FOREIGN KEY ("accepted_estimate_decision_id") REFERENCES "public"."estimate_proposal_decisions"("id") ON DELETE no action ON UPDATE no action;