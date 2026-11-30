CREATE UNIQUE INDEX "prescriptions_request_identity_uq" ON "prescriptions" USING btree ("practice_id","id","patient_id");
--> statement-breakpoint
CREATE TABLE "owner_requests" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"practice_id" uuid NOT NULL,
	"client_id" uuid NOT NULL,
	"patient_id" uuid NOT NULL,
	"appointment_id" uuid,
	"prescription_id" uuid,
	"kind" varchar(20) NOT NULL,
	"state" varchar(20) DEFAULT 'pending' NOT NULL,
	"operation_id" uuid NOT NULL,
	"reason" text NOT NULL,
	"snapshot" jsonb NOT NULL,
	"result" jsonb,
	"preferred_date" varchar(10),
	"preferred_time" varchar(5),
	"submitted_at" timestamp with time zone DEFAULT now() NOT NULL,
	"decided_at" timestamp with time zone,
	"decided_by" uuid,
	"decision_note" text,
	CONSTRAINT "owner_requests_kind_check" CHECK (("owner_requests"."kind" in ('cancel','reschedule') and "owner_requests"."appointment_id" is not null and "owner_requests"."prescription_id" is null) or ("owner_requests"."kind" = 'refill' and "owner_requests"."prescription_id" is not null and "owner_requests"."appointment_id" is null)),
	CONSTRAINT "owner_requests_state_check" CHECK (("owner_requests"."state" = 'pending' and "owner_requests"."decided_at" is null and "owner_requests"."decided_by" is null and "owner_requests"."decision_note" is null) or ("owner_requests"."state" in ('accepted','declined') and "owner_requests"."decided_at" is not null and "owner_requests"."decided_by" is not null and "owner_requests"."decision_note" is not null and length(btrim("owner_requests"."decision_note")) >= 5))
);
--> statement-breakpoint
ALTER TABLE "booking_intake_submissions" ADD COLUMN "owner_reason" text;--> statement-breakpoint
ALTER TABLE "owner_requests" ADD CONSTRAINT "owner_requests_practice_id_practices_id_fk" FOREIGN KEY ("practice_id") REFERENCES "public"."practices"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "owner_requests" ADD CONSTRAINT "owner_requests_patient_fk" FOREIGN KEY ("practice_id","patient_id","client_id") REFERENCES "public"."patients"("practice_id","id","client_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "owner_requests" ADD CONSTRAINT "owner_requests_appointment_fk" FOREIGN KEY ("practice_id","appointment_id","patient_id","client_id") REFERENCES "public"."appointments"("practice_id","id","patient_id","client_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "owner_requests" ADD CONSTRAINT "owner_requests_prescription_fk" FOREIGN KEY ("practice_id","prescription_id","patient_id") REFERENCES "public"."prescriptions"("practice_id","id","patient_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "owner_requests" ADD CONSTRAINT "owner_requests_actor_fk" FOREIGN KEY ("practice_id","decided_by") REFERENCES "public"."users"("practice_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "owner_requests_practice_id_uq" ON "owner_requests" USING btree ("practice_id","id");--> statement-breakpoint
CREATE UNIQUE INDEX "owner_requests_operation_uq" ON "owner_requests" USING btree ("practice_id","client_id","operation_id");--> statement-breakpoint
CREATE UNIQUE INDEX "owner_requests_pending_appointment_uq" ON "owner_requests" USING btree ("practice_id","appointment_id") WHERE "owner_requests"."state" = 'pending';--> statement-breakpoint
CREATE UNIQUE INDEX "owner_requests_pending_prescription_uq" ON "owner_requests" USING btree ("practice_id","prescription_id") WHERE "owner_requests"."state" = 'pending';--> statement-breakpoint
CREATE INDEX "owner_requests_inbox_idx" ON "owner_requests" USING btree ("practice_id","state","submitted_at");--> statement-breakpoint
