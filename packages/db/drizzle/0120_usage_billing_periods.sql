SET LOCAL lock_timeout = '5s';--> statement-breakpoint
SET LOCAL statement_timeout = '5min';--> statement-breakpoint
ALTER TABLE "practices" ADD COLUMN "billing_cadence" varchar(8);--> statement-breakpoint
ALTER TABLE "practices" ADD COLUMN "billing_period_start" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "practices" ADD COLUMN "billing_period_end" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "practices" ADD COLUMN "usage_period_start" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "practices" ADD COLUMN "usage_period_end" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "practices" ADD COLUMN "billed_location_quantity" integer;--> statement-breakpoint
ALTER TABLE "practices" ADD COLUMN "usage_meters_attached_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "usage_records" ADD COLUMN "feature" varchar(24);--> statement-breakpoint
ALTER TABLE "usage_records" ADD COLUMN "unit" varchar(24);--> statement-breakpoint
ALTER TABLE "usage_records" ADD COLUMN "billable_quantity" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "usage_records" ADD COLUMN "overage_quantity" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "usage_records" ADD COLUMN "source_key" varchar(200);--> statement-breakpoint
ALTER TABLE "usage_records" ADD COLUMN "occurred_at" timestamp with time zone DEFAULT now();--> statement-breakpoint
ALTER TABLE "usage_records" ADD COLUMN "provider" varchar(32);--> statement-breakpoint
ALTER TABLE "usage_records" ADD COLUMN "model" varchar(100);--> statement-breakpoint
ALTER TABLE "usage_records" ADD COLUMN "input_tokens" integer;--> statement-breakpoint
ALTER TABLE "usage_records" ADD COLUMN "cached_input_tokens" integer;--> statement-breakpoint
ALTER TABLE "usage_records" ADD COLUMN "output_tokens" integer;--> statement-breakpoint
ALTER TABLE "usage_records" ADD COLUMN "thinking_tokens" integer;--> statement-breakpoint
ALTER TABLE "usage_records" ADD COLUMN "estimated_cost_micros" integer;--> statement-breakpoint
ALTER TABLE "scribe_recordings" ADD COLUMN "metered_minutes" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
-- Earlier rows were metered per text message or per AI run against the old
-- per-subscription allowance. They keep counting toward the period they fall
-- in, and were already reported to the old meters, so they carry no overage.
UPDATE "usage_records"
SET
  "feature" = CASE WHEN "kind" = 'sms' THEN 'sms_out' ELSE 'agent' END,
  "unit" = CASE WHEN "kind" = 'sms' THEN 'text_segment' ELSE 'ai_action' END,
  "billable_quantity" = greatest("quantity", 0),
  "overage_quantity" = 0,
  "source_key" = 'legacy:' || "id"::text,
  "occurred_at" = "created_at";--> statement-breakpoint
-- Recordings already metered as 10-minute runs are not billed again by minute.
UPDATE "scribe_recordings"
SET "metered_minutes" = ceil("audio_seconds" / 60.0)::integer
WHERE "audio_seconds" > 0;--> statement-breakpoint
ALTER TABLE "usage_records" ALTER COLUMN "feature" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "usage_records" ALTER COLUMN "unit" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "usage_records" ALTER COLUMN "source_key" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "usage_records" ALTER COLUMN "occurred_at" SET NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "usage_records_source_uq" ON "usage_records" USING btree ("practice_id","feature","source_key");--> statement-breakpoint
CREATE INDEX "usage_records_unit_occurred_idx" ON "usage_records" USING btree ("practice_id","unit","occurred_at");--> statement-breakpoint
CREATE INDEX "usage_records_pending_overage_idx" ON "usage_records" USING btree ("occurred_at") WHERE "usage_records"."overage_quantity" > 0 and "usage_records"."stripe_metered_at" is null and "usage_records"."deleted_at" is null;--> statement-breakpoint
ALTER TABLE "practices" ADD CONSTRAINT "practices_billing_cadence_check" CHECK ("practices"."billing_cadence" is null or "practices"."billing_cadence" in ('month', 'year')) NOT VALID;--> statement-breakpoint
ALTER TABLE "practices" VALIDATE CONSTRAINT "practices_billing_cadence_check";--> statement-breakpoint
ALTER TABLE "practices" ADD CONSTRAINT "practices_billed_location_quantity_check" CHECK ("practices"."billed_location_quantity" is null or "practices"."billed_location_quantity" >= 0) NOT VALID;--> statement-breakpoint
ALTER TABLE "practices" VALIDATE CONSTRAINT "practices_billed_location_quantity_check";--> statement-breakpoint
ALTER TABLE "usage_records" ADD CONSTRAINT "usage_records_feature_check" CHECK ("usage_records"."feature" in ('agent', 'soap_draft', 'scribe_audio', 'sms_out')) NOT VALID;--> statement-breakpoint
ALTER TABLE "usage_records" VALIDATE CONSTRAINT "usage_records_feature_check";--> statement-breakpoint
ALTER TABLE "usage_records" ADD CONSTRAINT "usage_records_unit_check" CHECK ("usage_records"."unit" in ('ai_action', 'scribe_minute', 'text_segment')) NOT VALID;--> statement-breakpoint
ALTER TABLE "usage_records" VALIDATE CONSTRAINT "usage_records_unit_check";--> statement-breakpoint
ALTER TABLE "usage_records" ADD CONSTRAINT "usage_records_quantities_check" CHECK ("usage_records"."quantity" >= 0 and "usage_records"."billable_quantity" >= 0 and "usage_records"."overage_quantity" >= 0 and "usage_records"."overage_quantity" <= "usage_records"."billable_quantity") NOT VALID;--> statement-breakpoint
ALTER TABLE "usage_records" VALIDATE CONSTRAINT "usage_records_quantities_check";--> statement-breakpoint
ALTER TABLE "usage_records" ADD CONSTRAINT "usage_records_source_key_check" CHECK (length(btrim("usage_records"."source_key")) > 0) NOT VALID;--> statement-breakpoint
ALTER TABLE "usage_records" VALIDATE CONSTRAINT "usage_records_source_key_check";--> statement-breakpoint
ALTER TABLE "scribe_recordings" ADD CONSTRAINT "scribe_recordings_metered_minutes_check" CHECK ("scribe_recordings"."metered_minutes" >= 0) NOT VALID;--> statement-breakpoint
ALTER TABLE "scribe_recordings" VALIDATE CONSTRAINT "scribe_recordings_metered_minutes_check";
