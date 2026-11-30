SET LOCAL lock_timeout = '5s';--> statement-breakpoint
SET LOCAL statement_timeout = '5min';--> statement-breakpoint
CREATE TABLE "telemetry_instances" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"deleted_at" timestamp with time zone,
	"instance_id" uuid NOT NULL,
	"first_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	"ping_count" integer DEFAULT 1 NOT NULL,
	"schema_version" integer NOT NULL,
	"app_version" varchar(32) NOT NULL,
	"app_commit" varchar(40),
	"node_version" varchar(16),
	"country" varchar(2),
	"counts" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"modules" jsonb DEFAULT '{}'::jsonb NOT NULL,
	CONSTRAINT "telemetry_instances_country_check" CHECK ("telemetry_instances"."country" is null or "telemetry_instances"."country" ~ '^[A-Z]{2}$')
);
--> statement-breakpoint
CREATE TABLE "telemetry_settings" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"deleted_at" timestamp with time zone,
	"singleton" boolean DEFAULT true NOT NULL,
	"instance_id" uuid DEFAULT gen_random_uuid() NOT NULL,
	"sharing_enabled" boolean DEFAULT false NOT NULL,
	"sharing_changed_at" timestamp with time zone,
	"last_attempt_at" timestamp with time zone,
	"last_sent_at" timestamp with time zone,
	"last_status" varchar(16),
	CONSTRAINT "telemetry_settings_singleton_check" CHECK ("telemetry_settings"."singleton"),
	CONSTRAINT "telemetry_settings_last_status_check" CHECK ("telemetry_settings"."last_status" is null or "telemetry_settings"."last_status" in ('sent', 'failed'))
);
--> statement-breakpoint
ALTER TABLE "practices" ADD COLUMN "last_active_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "last_active_at" timestamp with time zone;--> statement-breakpoint
CREATE UNIQUE INDEX "telemetry_instances_instance_uq" ON "telemetry_instances" USING btree ("instance_id");--> statement-breakpoint
CREATE INDEX "telemetry_instances_last_seen_idx" ON "telemetry_instances" USING btree ("last_seen_at");--> statement-breakpoint
CREATE UNIQUE INDEX "telemetry_settings_singleton_uq" ON "telemetry_settings" USING btree ("singleton");--> statement-breakpoint
ALTER TABLE "telemetry_instances" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY system_only ON telemetry_instances
USING (coalesce(current_setting('app.rls_bypass', true), '') = 'on')
WITH CHECK (coalesce(current_setting('app.rls_bypass', true), '') = 'on');
--> statement-breakpoint
ALTER TABLE "telemetry_settings" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY system_only ON telemetry_settings
USING (coalesce(current_setting('app.rls_bypass', true), '') = 'on')
WITH CHECK (coalesce(current_setting('app.rls_bypass', true), '') = 'on');
