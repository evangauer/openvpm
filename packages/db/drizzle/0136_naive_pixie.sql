ALTER TABLE "care_reminders" ADD COLUMN "snoozed_until" date;--> statement-breakpoint
ALTER TABLE "care_reminders" ADD COLUMN "assigned_to" uuid;--> statement-breakpoint
ALTER TABLE "care_reminders" ADD CONSTRAINT "care_reminders_assignee_tenant_fk" FOREIGN KEY ("practice_id","assigned_to") REFERENCES "public"."users"("practice_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "care_reminders" ADD CONSTRAINT "care_reminders_snoozed_state_check" CHECK ("care_reminders"."snoozed_until" is null or "care_reminders"."status" = 'open');