-- Owner statements and their one-way review/decision history are evidence.
-- No authenticated writer may silently rewrite or delete the original content.
CREATE FUNCTION preserve_booking_intake_evidence() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Original owner intake cannot be deleted' USING ERRCODE = '23514';
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.channel NOT IN ('public', 'portal') OR NEW.reviewed_at IS NOT NULL OR NEW.reviewed_by IS NOT NULL THEN
      RAISE EXCEPTION 'Intake must begin as an unreviewed owner submission' USING ERRCODE = '23514';
    END IF;
  ELSE
    IF (to_jsonb(NEW) - 'reviewed_at' - 'reviewed_by') IS DISTINCT FROM (to_jsonb(OLD) - 'reviewed_at' - 'reviewed_by')
      OR OLD.reviewed_at IS NOT NULL OR NEW.reviewed_at IS NULL OR NEW.reviewed_by IS NULL
      OR NEW.reviewed_at < NEW.submitted_at THEN
      RAISE EXCEPTION 'Original owner intake and completed review are immutable' USING ERRCODE = '23514';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM users WHERE id = NEW.reviewed_by AND practice_id = NEW.practice_id AND deleted_at IS NULL AND role IN ('admin', 'veterinarian')) THEN
      RAISE EXCEPTION 'Intake review requires a clinician in this practice' USING ERRCODE = '23514';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER booking_intake_evidence_guard BEFORE INSERT OR UPDATE OR DELETE ON booking_intake_submissions FOR EACH ROW EXECUTE FUNCTION preserve_booking_intake_evidence();
--> statement-breakpoint
CREATE FUNCTION preserve_owner_request_evidence() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Owner request history cannot be deleted' USING ERRCODE = '23514';
  END IF;
  IF length(btrim(NEW.reason)) < 5 OR length(NEW.reason) > 2000
    OR (NEW.kind = 'reschedule' AND (NEW.preferred_date IS NULL OR NEW.preferred_time IS NULL))
    OR (NEW.kind <> 'reschedule' AND (NEW.preferred_date IS NOT NULL OR NEW.preferred_time IS NOT NULL)) THEN
    RAISE EXCEPTION 'Owner request is incomplete' USING ERRCODE = '23514';
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.state <> 'pending' OR NEW.result IS NOT NULL THEN
      RAISE EXCEPTION 'Owner requests must begin pending review' USING ERRCODE = '23514';
    END IF;
  ELSE
    IF (to_jsonb(NEW) - 'state' - 'decided_at' - 'decided_by' - 'decision_note' - 'result') IS DISTINCT FROM
       (to_jsonb(OLD) - 'state' - 'decided_at' - 'decided_by' - 'decision_note' - 'result')
       OR OLD.state <> 'pending' OR NEW.state NOT IN ('accepted', 'declined')
       OR NEW.decided_at < NEW.submitted_at
       OR (NEW.state = 'accepted' AND NEW.result IS NULL)
       OR (NEW.state = 'declined' AND NEW.result IS NOT NULL) THEN
      RAISE EXCEPTION 'Owner submission and completed decision are immutable' USING ERRCODE = '23514';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM users WHERE id = NEW.decided_by AND practice_id = NEW.practice_id AND deleted_at IS NULL
      AND (role IN ('admin', 'veterinarian') OR (role = 'front_desk' AND NEW.kind <> 'refill'))) THEN
      RAISE EXCEPTION 'Request decision requires an authorized reviewer in this practice' USING ERRCODE = '23514';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER owner_request_evidence_guard BEFORE INSERT OR UPDATE OR DELETE ON owner_requests FOR EACH ROW EXECUTE FUNCTION preserve_owner_request_evidence();
