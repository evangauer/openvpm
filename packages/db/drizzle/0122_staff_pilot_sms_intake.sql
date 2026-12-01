SET LOCAL lock_timeout = '5s';--> statement-breakpoint
SET LOCAL statement_timeout = '5min';--> statement-breakpoint
ALTER TABLE "sms_provider_events" ADD COLUMN "staff_pilot_enrollment_client_id" uuid;--> statement-breakpoint
ALTER TABLE "sms_provider_events" ADD CONSTRAINT "sms_provider_events_staff_pilot_enrollment_check" CHECK ("sms_provider_events"."staff_pilot_enrollment_client_id" is null or (
        "sms_provider_events"."provider" = 'telnyx' and "sms_provider_events"."kind" = 'inbound'
        and "sms_provider_events"."provider_event_type" = 'message.received'
        and "sms_provider_events"."inbound_classification" is not distinct from 'start'
        and upper(btrim(coalesce("sms_provider_events"."message_body", ''))) = 'START'
        and "sms_provider_events"."practice_id" is not null and "sms_provider_events"."location_id" is not null
        and "sms_provider_events"."from_e164" is not null and "sms_provider_events"."to_e164" is not null
        and nullif(trim("sms_provider_events"."messaging_profile_id"), '') is not null
      ));
--> statement-breakpoint
CREATE OR REPLACE FUNCTION guard_sms_provider_event_mutation()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
	IF coalesce(current_setting('app.ledger_maintenance', true), '') = 'on'
		AND current_user = (
			SELECT pg_catalog.pg_get_userbyid(class.relowner)
			FROM pg_catalog.pg_class class
			JOIN pg_catalog.pg_namespace namespace ON namespace.oid = class.relnamespace
			WHERE namespace.nspname = TG_TABLE_SCHEMA AND class.relname = TG_TABLE_NAME
		)
	THEN
		IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
		RETURN NEW;
	END IF;

	IF TG_OP = 'DELETE' THEN
		RAISE EXCEPTION USING ERRCODE = '55000', MESSAGE = 'SMS provider events cannot be deleted.';
	END IF;
	IF TG_OP = 'INSERT' THEN
		IF NEW.state <> 'pending' THEN
			RAISE EXCEPTION USING ERRCODE = '55000', MESSAGE = 'New SMS provider events must enter the pending state.';
		END IF;
		IF NEW.staff_pilot_enrollment_client_id IS NOT NULL AND NOT EXISTS (
			SELECT 1 FROM public.clients
			WHERE id = NEW.staff_pilot_enrollment_client_id
				AND practice_id = NEW.practice_id AND deleted_at IS NULL
		) THEN
			RAISE EXCEPTION USING ERRCODE = '23503', MESSAGE = 'Staff pilot enrollment requires an active contact in the attributed practice.';
		END IF;
		RETURN NEW;
	END IF;
	IF OLD.state IN ('projected', 'ignored', 'quarantined') THEN
		RAISE EXCEPTION USING ERRCODE = '55000', MESSAGE = 'Terminal SMS provider events are immutable.';
	END IF;

	IF NEW.id IS DISTINCT FROM OLD.id
		OR NEW.received_at IS DISTINCT FROM OLD.received_at
		OR NEW.provider IS DISTINCT FROM OLD.provider
		OR NEW.kind IS DISTINCT FROM OLD.kind
		OR NEW.provider_event_id IS DISTINCT FROM OLD.provider_event_id
		OR NEW.provider_message_id IS DISTINCT FROM OLD.provider_message_id
		OR NEW.provider_event_type IS DISTINCT FROM OLD.provider_event_type
		OR NEW.event_key IS DISTINCT FROM OLD.event_key
		OR NEW.raw_body_fingerprint_sha256 IS DISTINCT FROM OLD.raw_body_fingerprint_sha256
		OR NEW.occurred_at IS DISTINCT FROM OLD.occurred_at
		OR NEW.from_e164 IS DISTINCT FROM OLD.from_e164
		OR NEW.to_e164 IS DISTINCT FROM OLD.to_e164
		OR NEW.messaging_profile_id IS DISTINCT FROM OLD.messaging_profile_id
		OR NEW.message_body IS DISTINCT FROM OLD.message_body
		OR NEW.inbound_classification IS DISTINCT FROM OLD.inbound_classification
		OR NEW.staff_pilot_enrollment_client_id IS DISTINCT FROM OLD.staff_pilot_enrollment_client_id
		OR NEW.delivery_classification IS DISTINCT FROM OLD.delivery_classification
		OR NEW.provider_status IS DISTINCT FROM OLD.provider_status
		OR NEW.provider_error_code IS DISTINCT FROM OLD.provider_error_code
		OR NEW.a2p_brand_id IS DISTINCT FROM OLD.a2p_brand_id
		OR NEW.a2p_campaign_id IS DISTINCT FROM OLD.a2p_campaign_id
		OR NEW.a2p_phone_e164 IS DISTINCT FROM OLD.a2p_phone_e164
		OR NEW.a2p_status IS DISTINCT FROM OLD.a2p_status
		OR NEW.a2p_type IS DISTINCT FROM OLD.a2p_type
		OR NEW.a2p_event_type IS DISTINCT FROM OLD.a2p_event_type
		OR NEW.a2p_observed_status IS DISTINCT FROM OLD.a2p_observed_status
		OR NEW.provider_detail IS DISTINCT FROM OLD.provider_detail
	THEN
		RAISE EXCEPTION USING ERRCODE = '55000', MESSAGE = 'SMS provider event facts are immutable.';
	END IF;

	IF (OLD.practice_id IS NOT NULL AND NEW.practice_id IS DISTINCT FROM OLD.practice_id)
		OR (OLD.location_id IS NOT NULL AND NEW.location_id IS DISTINCT FROM OLD.location_id)
	THEN
		RAISE EXCEPTION USING ERRCODE = '55000', MESSAGE = 'SMS provider event attribution is set-once.';
	END IF;
	IF OLD.processed_at IS NOT NULL AND NEW.processed_at IS DISTINCT FROM OLD.processed_at THEN
		RAISE EXCEPTION USING ERRCODE = '55000', MESSAGE = 'SMS provider event processing time is set-once.';
	END IF;
	IF NEW.attempt_count < OLD.attempt_count THEN
		RAISE EXCEPTION USING ERRCODE = '55000', MESSAGE = 'SMS provider event attempts cannot decrease.';
	END IF;
	IF NEW.last_attempt_at IS DISTINCT FROM OLD.last_attempt_at AND (
		NEW.attempt_count <= OLD.attempt_count
		OR NEW.last_attempt_at IS NULL
		OR (OLD.last_attempt_at IS NOT NULL AND NEW.last_attempt_at <= OLD.last_attempt_at)
	) THEN
		RAISE EXCEPTION USING ERRCODE = '55000', MESSAGE = 'SMS provider event attempt time must advance with its attempt count.';
	END IF;
	IF NEW.attempt_count > OLD.attempt_count
		AND NEW.last_attempt_at IS NOT DISTINCT FROM OLD.last_attempt_at
	THEN
		RAISE EXCEPTION USING ERRCODE = '55000', MESSAGE = 'SMS provider event attempt increments require a new attempt time.';
	END IF;

	IF NOT (
		(OLD.state = 'pending' AND NEW.state IN ('pending', 'retry', 'blocked_recovery', 'projected', 'ignored', 'quarantined'))
		OR (OLD.state = 'retry' AND NEW.state IN ('retry', 'blocked_recovery', 'projected', 'ignored', 'quarantined'))
		OR (OLD.state = 'blocked_recovery' AND NEW.state IN ('retry', 'blocked_recovery', 'projected', 'ignored', 'quarantined'))
	) THEN
		RAISE EXCEPTION USING ERRCODE = '55000', MESSAGE = 'SMS provider event state transition is not permitted.';
	END IF;
	RETURN NEW;
END;
$$;
