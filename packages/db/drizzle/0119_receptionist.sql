CREATE TABLE "receptionist_calls" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"deleted_at" timestamp with time zone,
	"practice_id" uuid NOT NULL,
	"location_id" uuid NOT NULL,
	"config_id" uuid NOT NULL,
	"provider" varchar(16) DEFAULT 'grok' NOT NULL,
	"provider_call_id" varchar(200) NOT NULL,
	"webhook_event_id" varchar(200) NOT NULL,
	"caller_number" varchar(16),
	"called_number" varchar(16) NOT NULL,
	"status" varchar(16) DEFAULT 'active' NOT NULL,
	"terminal_reason" varchar(32),
	"started_at" timestamp with time zone DEFAULT now() NOT NULL,
	"ended_at" timestamp with time zone,
	"duration_seconds" integer,
	"usage_verified" boolean DEFAULT false NOT NULL,
	"budget_seconds" integer DEFAULT 0 NOT NULL,
	"reserved_seconds" integer NOT NULL,
	"period_month" varchar(7) NOT NULL,
	"worker_id" varchar(100) NOT NULL,
	"lease_hash" varchar(64) NOT NULL,
	"lease_expires_at" timestamp with time zone NOT NULL,
	"event_count" integer DEFAULT 0 NOT NULL,
	"handled_at" timestamp with time zone,
	CONSTRAINT "receptionist_calls_status_check" CHECK ("receptionist_calls"."status" in ('active','recovering','ended')),
	CONSTRAINT "receptionist_calls_bounds" CHECK ("receptionist_calls"."reserved_seconds" between 60 and 900 and "receptionist_calls"."budget_seconds" >= 0 and ("receptionist_calls"."duration_seconds" is null or "receptionist_calls"."duration_seconds" >= 0) and "receptionist_calls"."event_count" between 0 and 1000),
	CONSTRAINT "receptionist_calls_lifecycle_check" CHECK (("receptionist_calls"."status" = 'ended' and "receptionist_calls"."ended_at" is not null and "receptionist_calls"."terminal_reason" is not null) or ("receptionist_calls"."status" <> 'ended' and "receptionist_calls"."ended_at" is null and "receptionist_calls"."terminal_reason" is null)),
	CONSTRAINT "receptionist_calls_provider_check" CHECK ("receptionist_calls"."provider" = 'grok')
);
--> statement-breakpoint
CREATE TABLE "receptionist_configs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"deleted_at" timestamp with time zone,
	"practice_id" uuid NOT NULL,
	"location_id" uuid NOT NULL,
	"enabled" boolean DEFAULT false NOT NULL,
	"greeting" text NOT NULL,
	"instructions" text DEFAULT '' NOT NULL,
	"hours" text DEFAULT '' NOT NULL,
	"transfer_number" varchar(16),
	"voice" varchar(16) DEFAULT 'Ara' NOT NULL,
	"max_call_seconds" integer DEFAULT 300 NOT NULL,
	"max_concurrent_calls" integer DEFAULT 1 NOT NULL,
	CONSTRAINT "receptionist_configs_bounds" CHECK ("receptionist_configs"."max_call_seconds" between 60 and 900 and "receptionist_configs"."max_concurrent_calls" between 1 and 5 and length("receptionist_configs"."greeting") between 1 and 1000 and length("receptionist_configs"."instructions") <= 12000 and length("receptionist_configs"."hours") <= 2000),
	CONSTRAINT "receptionist_configs_voice_check" CHECK ("receptionist_configs"."voice" in ('Ara','Rex','Sal','Eve','Leo')),
	CONSTRAINT "receptionist_configs_transfer_phone_check" CHECK ("receptionist_configs"."transfer_number" is null or "receptionist_configs"."transfer_number" ~ '^[+][1-9][0-9]{7,14}$')
);
--> statement-breakpoint
CREATE TABLE "receptionist_events" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"deleted_at" timestamp with time zone,
	"practice_id" uuid NOT NULL,
	"call_id" uuid NOT NULL,
	"event_id" varchar(200) NOT NULL,
	"sequence" integer NOT NULL,
	"type" varchar(32) NOT NULL,
	"payload" jsonb NOT NULL,
	CONSTRAINT "receptionist_events_type_check" CHECK ("receptionist_events"."type" in ('transcript','message','appointment_request','transfer','usage'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX "receptionist_calls_provider_call_uq" ON "receptionist_calls" USING btree ("provider","provider_call_id");--> statement-breakpoint
CREATE UNIQUE INDEX "receptionist_calls_webhook_event_uq" ON "receptionist_calls" USING btree ("provider","webhook_event_id");--> statement-breakpoint
CREATE UNIQUE INDEX "receptionist_calls_tenant_uq" ON "receptionist_calls" USING btree ("practice_id","id");--> statement-breakpoint
CREATE UNIQUE INDEX "receptionist_configs_location_uq" ON "receptionist_configs" USING btree ("practice_id","location_id");--> statement-breakpoint
CREATE UNIQUE INDEX "receptionist_configs_tenant_uq" ON "receptionist_configs" USING btree ("practice_id","location_id","id");--> statement-breakpoint
CREATE UNIQUE INDEX "receptionist_events_call_event_uq" ON "receptionist_events" USING btree ("call_id","event_id");--> statement-breakpoint
CREATE UNIQUE INDEX "receptionist_events_sequence_uq" ON "receptionist_events" USING btree ("call_id","sequence");--> statement-breakpoint
ALTER TABLE "receptionist_calls" ADD CONSTRAINT "receptionist_calls_practice_id_practices_id_fk" FOREIGN KEY ("practice_id") REFERENCES "public"."practices"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "receptionist_calls" ADD CONSTRAINT "receptionist_calls_config_tenant_fk" FOREIGN KEY ("practice_id","location_id","config_id") REFERENCES "public"."receptionist_configs"("practice_id","location_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "receptionist_configs" ADD CONSTRAINT "receptionist_configs_practice_id_practices_id_fk" FOREIGN KEY ("practice_id") REFERENCES "public"."practices"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "receptionist_configs" ADD CONSTRAINT "receptionist_configs_location_tenant_fk" FOREIGN KEY ("practice_id","location_id") REFERENCES "public"."locations"("practice_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "receptionist_events" ADD CONSTRAINT "receptionist_events_practice_id_practices_id_fk" FOREIGN KEY ("practice_id") REFERENCES "public"."practices"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "receptionist_events" ADD CONSTRAINT "receptionist_events_call_tenant_fk" FOREIGN KEY ("practice_id","call_id") REFERENCES "public"."receptionist_calls"("practice_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "receptionist_calls_practice_started_idx" ON "receptionist_calls" USING btree ("practice_id","started_at");--> statement-breakpoint
CREATE INDEX "receptionist_calls_budget_idx" ON "receptionist_calls" USING btree ("practice_id","period_month","status");--> statement-breakpoint
CREATE INDEX "receptionist_calls_recovery_idx" ON "receptionist_calls" USING btree ("status","lease_expires_at");--> statement-breakpoint
CREATE INDEX "receptionist_events_call_idx" ON "receptionist_events" USING btree ("practice_id","call_id","created_at");
--> statement-breakpoint
ALTER TABLE receptionist_configs ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_isolation ON receptionist_configs
USING (coalesce(current_setting('app.rls_bypass', true), '') = 'on' OR practice_id = nullif(current_setting('app.current_practice_id', true), '')::uuid)
WITH CHECK (coalesce(current_setting('app.rls_bypass', true), '') = 'on' OR practice_id = nullif(current_setting('app.current_practice_id', true), '')::uuid);

--> statement-breakpoint
ALTER TABLE receptionist_calls ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_isolation ON receptionist_calls
USING (coalesce(current_setting('app.rls_bypass', true), '') = 'on' OR practice_id = nullif(current_setting('app.current_practice_id', true), '')::uuid)
WITH CHECK (coalesce(current_setting('app.rls_bypass', true), '') = 'on' OR practice_id = nullif(current_setting('app.current_practice_id', true), '')::uuid);

--> statement-breakpoint
ALTER TABLE receptionist_events ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_isolation ON receptionist_events
USING (coalesce(current_setting('app.rls_bypass', true), '') = 'on' OR practice_id = nullif(current_setting('app.current_practice_id', true), '')::uuid)
WITH CHECK (coalesce(current_setting('app.rls_bypass', true), '') = 'on' OR practice_id = nullif(current_setting('app.current_practice_id', true), '')::uuid);
