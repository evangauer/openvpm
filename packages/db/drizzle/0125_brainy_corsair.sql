CREATE TABLE "wellness_collections" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"practice_id" uuid NOT NULL,
	"client_id" uuid NOT NULL,
	"enrollment_id" uuid NOT NULL,
	"authorization_id" uuid NOT NULL,
	"invoice_id" uuid NOT NULL,
	"account_id" text NOT NULL,
	"customer_id" text NOT NULL,
	"payment_method_id" text NOT NULL,
	"amount_cents" integer NOT NULL,
	"currency" text NOT NULL,
	"payment_intent_id" text,
	"state" text DEFAULT 'queued' NOT NULL,
	"started_at" timestamp with time zone,
	"next_attempt_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "wellness_payment_authorizations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"practice_id" uuid NOT NULL,
	"client_id" uuid NOT NULL,
	"enrollment_id" uuid NOT NULL,
	"account_id" text NOT NULL,
	"customer_id" text,
	"session_id" text,
	"payment_method_id" text,
	"state" text DEFAULT 'pending' NOT NULL,
	"consent" text NOT NULL,
	"consent_amount_cents" integer NOT NULL,
	"currency" text NOT NULL,
	"interval" text NOT NULL,
	"consented_at" timestamp with time zone DEFAULT now() NOT NULL,
	"revoked_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "wellness_collections" ADD CONSTRAINT "wellness_collections_practice_id_practices_id_fk" FOREIGN KEY ("practice_id") REFERENCES "public"."practices"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "wellness_collections" ADD CONSTRAINT "wellness_collections_client_id_clients_id_fk" FOREIGN KEY ("client_id") REFERENCES "public"."clients"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "wellness_collections" ADD CONSTRAINT "wellness_collections_enrollment_id_wellness_enrollments_id_fk" FOREIGN KEY ("enrollment_id") REFERENCES "public"."wellness_enrollments"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "wellness_collections" ADD CONSTRAINT "wellness_collections_authorization_id_wellness_payment_authorizations_id_fk" FOREIGN KEY ("authorization_id") REFERENCES "public"."wellness_payment_authorizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "wellness_collections" ADD CONSTRAINT "wellness_collections_invoice_id_invoices_id_fk" FOREIGN KEY ("invoice_id") REFERENCES "public"."invoices"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "wellness_payment_authorizations" ADD CONSTRAINT "wellness_payment_authorizations_practice_id_practices_id_fk" FOREIGN KEY ("practice_id") REFERENCES "public"."practices"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "wellness_payment_authorizations" ADD CONSTRAINT "wellness_payment_authorizations_client_id_clients_id_fk" FOREIGN KEY ("client_id") REFERENCES "public"."clients"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "wellness_payment_authorizations" ADD CONSTRAINT "wellness_payment_authorizations_enrollment_id_wellness_enrollments_id_fk" FOREIGN KEY ("enrollment_id") REFERENCES "public"."wellness_enrollments"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "wellness_collection_invoice_uq" ON "wellness_collections" USING btree ("invoice_id");--> statement-breakpoint
CREATE UNIQUE INDEX "wellness_collection_intent_uq" ON "wellness_collections" USING btree ("account_id","payment_intent_id");--> statement-breakpoint
CREATE INDEX "wellness_collection_due_idx" ON "wellness_collections" USING btree ("next_attempt_at","state");--> statement-breakpoint
CREATE UNIQUE INDEX "wellness_authorization_current_uq" ON "wellness_payment_authorizations" USING btree ("practice_id","enrollment_id") WHERE "wellness_payment_authorizations"."state" <> 'revoked';--> statement-breakpoint
-- Every financial writer (staff, portal, imports and old Checkout sessions)
-- must serialize with the durable collection reservation on the invoice row.
CREATE OR REPLACE FUNCTION guard_wellness_invoice_collection() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE target uuid;
BEGIN
  IF TG_TABLE_NAME = 'invoices' THEN target := OLD.id;
  ELSIF TG_OP = 'DELETE' THEN target := OLD.invoice_id;
  ELSE target := NEW.invoice_id; END IF;
  IF TG_OP = 'UPDATE' AND TG_TABLE_NAME <> 'invoices' THEN
    PERFORM id FROM invoices WHERE id = OLD.invoice_id FOR UPDATE;
    IF EXISTS (SELECT 1 FROM wellness_collections WHERE invoice_id = OLD.invoice_id AND state NOT IN ('succeeded', 'cancelled')) THEN
      RAISE EXCEPTION 'Automatic wellness payment reserved; reconcile or cancel collection first' USING ERRCODE = '55000';
    END IF;
  END IF;
  PERFORM id FROM invoices WHERE id = target FOR UPDATE;
  IF EXISTS (SELECT 1 FROM wellness_collections WHERE invoice_id = target AND state NOT IN ('succeeded', 'cancelled')) THEN
    RAISE EXCEPTION 'Automatic wellness payment reserved; reconcile or cancel collection first' USING ERRCODE = '55000';
  END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER wellness_invoice_guard BEFORE UPDATE OR DELETE ON invoices FOR EACH ROW EXECUTE FUNCTION guard_wellness_invoice_collection();
--> statement-breakpoint
CREATE TRIGGER wellness_payment_guard BEFORE INSERT OR UPDATE OR DELETE ON payments FOR EACH ROW EXECUTE FUNCTION guard_wellness_invoice_collection();
--> statement-breakpoint
CREATE TRIGGER wellness_adjustment_guard BEFORE INSERT OR UPDATE OR DELETE ON invoice_adjustments FOR EACH ROW EXECUTE FUNCTION guard_wellness_invoice_collection();
--> statement-breakpoint
CREATE TRIGGER wellness_item_guard BEFORE INSERT OR UPDATE OR DELETE ON invoice_items FOR EACH ROW EXECUTE FUNCTION guard_wellness_invoice_collection();

--> statement-breakpoint

CREATE UNIQUE INDEX "wellness_enrollment_identity_uq" ON "wellness_enrollments" USING btree ("practice_id","id","client_id");--> statement-breakpoint

CREATE UNIQUE INDEX "wellness_auth_identity_uq" ON "wellness_payment_authorizations" USING btree ("practice_id","id","client_id","enrollment_id","account_id");--> statement-breakpoint
ALTER TABLE "wellness_collections" ADD COLUMN "application_fee_cents" integer DEFAULT 0 NOT NULL;--> statement-breakpoint

ALTER TABLE "wellness_collections" ADD CONSTRAINT "wellness_collection_auth_scope_fk" FOREIGN KEY ("practice_id","authorization_id","client_id","enrollment_id","account_id") REFERENCES "public"."wellness_payment_authorizations"("practice_id","id","client_id","enrollment_id","account_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint

ALTER TABLE "wellness_collections" ADD CONSTRAINT "wellness_collection_invoice_scope_fk" FOREIGN KEY ("practice_id","invoice_id") REFERENCES "public"."invoices"("practice_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint

ALTER TABLE "wellness_payment_authorizations" ADD CONSTRAINT "wellness_auth_enrollment_scope_fk" FOREIGN KEY ("practice_id","enrollment_id","client_id") REFERENCES "public"."wellness_enrollments"("practice_id","id","client_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint

ALTER TABLE "wellness_payment_authorizations" ADD CONSTRAINT "wellness_auth_client_scope_fk" FOREIGN KEY ("practice_id","client_id") REFERENCES "public"."clients"("practice_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint

ALTER TABLE "wellness_collections" ADD CONSTRAINT "wellness_collection_state_check" CHECK ("wellness_collections"."state" in ('queued', 'pending', 'authentication_required', 'failed', 'cancel_requested', 'cancelled', 'succeeded', 'review_required'));--> statement-breakpoint

ALTER TABLE "wellness_collections" ADD CONSTRAINT "wellness_collection_amount_check" CHECK ("wellness_collections"."amount_cents" > 0 and "wellness_collections"."application_fee_cents" >= 0 and "wellness_collections"."application_fee_cents" < "wellness_collections"."amount_cents");--> statement-breakpoint

ALTER TABLE "wellness_payment_authorizations" ADD CONSTRAINT "wellness_auth_state_check" CHECK ("wellness_payment_authorizations"."state" in ('pending', 'active', 'revoked'));