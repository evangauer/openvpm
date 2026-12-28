SET LOCAL lock_timeout = '5s';--> statement-breakpoint
ALTER TABLE "growth_leads" ADD COLUMN "updates_requested_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "growth_leads" ADD COLUMN "updates_disclosure" varchar(32);
