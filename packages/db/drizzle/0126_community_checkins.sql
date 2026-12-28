SET LOCAL lock_timeout = '5s';--> statement-breakpoint
SET LOCAL statement_timeout = '5min';--> statement-breakpoint
CREATE TABLE "community_checkins" (
	"receipt_hash" varchar(64) PRIMARY KEY NOT NULL,
	"country" varchar(2),
	"activity" varchar(16),
	"map_consent" boolean DEFAULT false NOT NULL,
	CONSTRAINT "community_checkins_response" CHECK (("community_checkins"."country" is null and "community_checkins"."activity" is null and not "community_checkins"."map_consent")
        or ("community_checkins"."country" is not null and "community_checkins"."country" ~ '^[A-Z]{2}$'
          and "community_checkins"."activity" is not null and "community_checkins"."activity" in ('exploring','building','piloting','running')))
);
--> statement-breakpoint
ALTER TABLE "community_checkins" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY system_only ON community_checkins
USING (coalesce(current_setting('app.rls_bypass', true), '') = 'on')
WITH CHECK (coalesce(current_setting('app.rls_bypass', true), '') = 'on');
--> statement-breakpoint
REVOKE ALL ON community_checkins FROM PUBLIC;
--> statement-breakpoint
DO $$
DECLARE r text;
BEGIN
  FOREACH r IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
      EXECUTE format('REVOKE ALL ON community_checkins FROM %I', r);
    END IF;
  END LOOP;
END $$;
