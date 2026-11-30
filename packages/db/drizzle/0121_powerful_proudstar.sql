CREATE TABLE "booking_intake_submissions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"practice_id" uuid NOT NULL,
	"client_id" uuid NOT NULL,
	"patient_id" uuid NOT NULL,
	"appointment_id" uuid NOT NULL,
	"channel" varchar(20) NOT NULL,
	"submitted_at" timestamp with time zone DEFAULT now() NOT NULL,
	"answers" jsonb NOT NULL,
	"reviewed_at" timestamp with time zone,
	"reviewed_by" uuid
);
--> statement-breakpoint
ALTER TABLE "booking_intake_submissions" ADD CONSTRAINT "booking_intake_submissions_practice_id_practices_id_fk" FOREIGN KEY ("practice_id") REFERENCES "public"."practices"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "booking_intake_submissions" ADD CONSTRAINT "booking_intake_appointment_fk" FOREIGN KEY ("practice_id","appointment_id","patient_id","client_id") REFERENCES "public"."appointments"("practice_id","id","patient_id","client_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "booking_intake_submissions" ADD CONSTRAINT "booking_intake_reviewer_fk" FOREIGN KEY ("practice_id","reviewed_by") REFERENCES "public"."users"("practice_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "booking_intake_appointment_uq" ON "booking_intake_submissions" USING btree ("practice_id","appointment_id");--> statement-breakpoint
CREATE INDEX "booking_intake_practice_idx" ON "booking_intake_submissions" USING btree ("practice_id");