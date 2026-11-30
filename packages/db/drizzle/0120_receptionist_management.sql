CREATE TABLE "receptionist_activity" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"deleted_at" timestamp with time zone,
	"practice_id" uuid NOT NULL,
	"call_id" uuid NOT NULL,
	"actor_id" uuid NOT NULL,
	"action" varchar(16) NOT NULL,
	"body" text NOT NULL,
	CONSTRAINT "receptionist_activity_content_check" CHECK ("receptionist_activity"."action" in ('note','assignment','status') and length("receptionist_activity"."body") between 1 and 4000)
);
--> statement-breakpoint
CREATE TABLE "receptionist_service_status" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"deleted_at" timestamp with time zone,
	"practice_id" uuid NOT NULL,
	"location_id" uuid NOT NULL,
	"phone_number" varchar(16) NOT NULL,
	"worker_id" varchar(100) NOT NULL,
	"storage_ready" boolean NOT NULL,
	"version" varchar(40) NOT NULL,
	"last_seen_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
ALTER TABLE "receptionist_calls" ADD COLUMN "handled_by" uuid;--> statement-breakpoint
ALTER TABLE "receptionist_calls" ADD COLUMN "mode" varchar(8) DEFAULT 'live' NOT NULL;--> statement-breakpoint
ALTER TABLE "receptionist_calls" ADD COLUMN "config_revision" integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "receptionist_calls" ADD COLUMN "config_snapshot" jsonb;--> statement-breakpoint
ALTER TABLE "receptionist_calls" ADD COLUMN "followup_status" varchar(16) DEFAULT 'open' NOT NULL;--> statement-breakpoint
ALTER TABLE "receptionist_calls" ADD COLUMN "assignee_id" uuid;--> statement-breakpoint
ALTER TABLE "receptionist_configs" ADD COLUMN "faqs" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "receptionist_configs" ADD COLUMN "emergency_instructions" text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE "receptionist_configs" ADD COLUMN "draft_revision" integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "receptionist_configs" ADD COLUMN "published_revision" integer;--> statement-breakpoint
ALTER TABLE "receptionist_configs" ADD COLUMN "published_config" jsonb;--> statement-breakpoint
ALTER TABLE "receptionist_configs" ADD COLUMN "published_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "receptionist_configs" ADD COLUMN "published_by" uuid;--> statement-breakpoint
ALTER TABLE "receptionist_configs" ADD COLUMN "test_caller_number" varchar(16);--> statement-breakpoint
ALTER TABLE "receptionist_configs" ADD COLUMN "test_expires_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "receptionist_configs" ADD COLUMN "test_revision" integer;--> statement-breakpoint
ALTER TABLE "receptionist_configs" ADD COLUMN "approved_call_id" uuid;--> statement-breakpoint
ALTER TABLE "receptionist_configs" ADD COLUMN "approved_revision" integer;--> statement-breakpoint
ALTER TABLE "receptionist_configs" ADD COLUMN "approved_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "receptionist_configs" ADD COLUMN "approved_by" uuid;--> statement-breakpoint
ALTER TABLE "receptionist_activity" ADD CONSTRAINT "receptionist_activity_practice_id_practices_id_fk" FOREIGN KEY ("practice_id") REFERENCES "public"."practices"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "receptionist_activity" ADD CONSTRAINT "receptionist_activity_call_tenant_fk" FOREIGN KEY ("practice_id","call_id") REFERENCES "public"."receptionist_calls"("practice_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "receptionist_activity" ADD CONSTRAINT "receptionist_activity_actor_tenant_fk" FOREIGN KEY ("practice_id","actor_id") REFERENCES "public"."users"("practice_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "receptionist_service_status" ADD CONSTRAINT "receptionist_service_status_practice_id_practices_id_fk" FOREIGN KEY ("practice_id") REFERENCES "public"."practices"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "receptionist_service_status" ADD CONSTRAINT "receptionist_service_location_tenant_fk" FOREIGN KEY ("practice_id","location_id") REFERENCES "public"."locations"("practice_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "receptionist_activity_call_idx" ON "receptionist_activity" USING btree ("practice_id","call_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "receptionist_service_line_worker_uq" ON "receptionist_service_status" USING btree ("phone_number","worker_id");--> statement-breakpoint
CREATE INDEX "receptionist_service_location_idx" ON "receptionist_service_status" USING btree ("practice_id","location_id","last_seen_at");--> statement-breakpoint
ALTER TABLE "receptionist_calls" ADD CONSTRAINT "receptionist_calls_assignee_tenant_fk" FOREIGN KEY ("practice_id","assignee_id") REFERENCES "public"."users"("practice_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "receptionist_calls" ADD CONSTRAINT "receptionist_calls_handler_tenant_fk" FOREIGN KEY ("practice_id","handled_by") REFERENCES "public"."users"("practice_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "receptionist_configs" ADD CONSTRAINT "receptionist_configs_publisher_tenant_fk" FOREIGN KEY ("practice_id","published_by") REFERENCES "public"."users"("practice_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "receptionist_configs" ADD CONSTRAINT "receptionist_configs_approver_tenant_fk" FOREIGN KEY ("practice_id","approved_by") REFERENCES "public"."users"("practice_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "receptionist_calls" ADD CONSTRAINT "receptionist_calls_mode_check" CHECK ("receptionist_calls"."mode" in ('live','test') and "receptionist_calls"."config_revision" > 0);--> statement-breakpoint
ALTER TABLE "receptionist_calls" ADD CONSTRAINT "receptionist_calls_followup_check" CHECK ("receptionist_calls"."followup_status" in ('open','in_progress','done'));--> statement-breakpoint
ALTER TABLE "receptionist_configs" ADD CONSTRAINT "receptionist_configs_revision_check" CHECK ("receptionist_configs"."draft_revision" > 0 and ("receptionist_configs"."published_revision" is null or "receptionist_configs"."published_revision" > 0) and ("receptionist_configs"."approved_revision" is null or "receptionist_configs"."approved_revision" > 0));--> statement-breakpoint
-- Existing settings need the same tested publication path as new installations.
UPDATE receptionist_configs SET enabled = false;
--> statement-breakpoint
UPDATE receptionist_calls SET followup_status = 'done' WHERE handled_at IS NOT NULL;
--> statement-breakpoint
ALTER TABLE receptionist_activity ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_isolation ON receptionist_activity
  USING (coalesce(current_setting('app.rls_bypass', true), '') = 'on' OR practice_id = nullif(current_setting('app.current_practice_id', true), '')::uuid)
  WITH CHECK (coalesce(current_setting('app.rls_bypass', true), '') = 'on' OR practice_id = nullif(current_setting('app.current_practice_id', true), '')::uuid);
--> statement-breakpoint
ALTER TABLE receptionist_service_status ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_isolation ON receptionist_service_status
  USING (coalesce(current_setting('app.rls_bypass', true), '') = 'on' OR practice_id = nullif(current_setting('app.current_practice_id', true), '')::uuid)
  WITH CHECK (coalesce(current_setting('app.rls_bypass', true), '') = 'on' OR practice_id = nullif(current_setting('app.current_practice_id', true), '')::uuid);
