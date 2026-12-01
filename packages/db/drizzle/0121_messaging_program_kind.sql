SET LOCAL lock_timeout = '5s';--> statement-breakpoint
SET LOCAL statement_timeout = '5min';--> statement-breakpoint
CREATE TYPE "public"."messaging_program_kind" AS ENUM('clinic', 'staff_pilot');--> statement-breakpoint
ALTER TABLE "messaging_registrations" ADD COLUMN "program_kind" "messaging_program_kind" DEFAULT 'clinic' NOT NULL;--> statement-breakpoint
ALTER TABLE "messaging_registrations" ADD COLUMN "staff_pilot_messaging_profile_id" varchar(128);--> statement-breakpoint
ALTER TABLE "messaging_registrations" ADD COLUMN "staff_pilot_sender_e164" varchar(16);--> statement-breakpoint
ALTER TABLE "messaging_registrations" ADD CONSTRAINT "messaging_registrations_staff_pilot_sender_check" CHECK (("messaging_registrations"."staff_pilot_sender_e164" is null and "messaging_registrations"."staff_pilot_messaging_profile_id" is null) or ("messaging_registrations"."program_kind" = 'staff_pilot' and "messaging_registrations"."staff_pilot_sender_e164" is not null and "messaging_registrations"."staff_pilot_sender_e164" ~ '^[+]1[0-9]{10}$' and nullif(trim("messaging_registrations"."staff_pilot_messaging_profile_id"), '') is not null));--> statement-breakpoint
ALTER TABLE "messaging_registrations" ADD CONSTRAINT "messaging_registrations_staff_pilot_usecase_check" CHECK ("messaging_registrations"."program_kind" <> 'staff_pilot' or "messaging_registrations"."campaign_usecase" = 'ACCOUNT_NOTIFICATION');
