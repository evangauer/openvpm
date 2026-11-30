-- Financial agreement evidence is immutable and distinct from clinical consent.
CREATE FUNCTION estimate_proposal_matches_invoice(proposal_id uuid) RETURNS boolean
LANGUAGE sql STABLE AS $$
  SELECT coalesce((SELECT r.snapshot->>'invoiceId'=i.id::text
    AND r.snapshot->>'clientId'=i.client_id::text
    AND (r.snapshot->>'patientId') IS NOT DISTINCT FROM i.patient_id::text
    AND (r.snapshot->>'appointmentId') IS NOT DISTINCT FROM i.appointment_id::text
    AND (r.snapshot->>'validUntil') IS NOT DISTINCT FROM i.due_date::text
    AND (r.snapshot->>'subtotal')::numeric=i.subtotal
    AND (r.snapshot->>'tax')::numeric=i.tax
    AND (r.snapshot->>'total')::numeric=i.total
    AND r.snapshot->'items'=coalesce((SELECT jsonb_agg(jsonb_build_object(
      'id',li.id,'description',li.description,'quantity',li.quantity,
      'unitPrice',li.unit_price::text,'total',li.total::text,'taxable',li.taxable,
      'itemType',li.item_type,'itemId',li.item_id) ORDER BY li.created_at,li.id)
      FROM invoice_items li WHERE li.invoice_id=i.id AND li.deleted_at IS NULL),'[]'::jsonb)
    AND NOT EXISTS(SELECT 1 FROM invoice_items li WHERE li.invoice_id=i.id AND li.deleted_at IS NULL
      AND (li.source_prescription_id IS NOT NULL OR li.source_dispense_charge_id IS NOT NULL))
    FROM estimate_proposal_revisions r JOIN invoices i ON i.id=r.invoice_id AND i.practice_id=r.practice_id
    WHERE r.id=proposal_id),false);
$$;
--> statement-breakpoint
CREATE FUNCTION preserve_estimate_revision() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE previous estimate_proposal_revisions%ROWTYPE; source invoices%ROWTYPE; restoring boolean;
BEGIN
  IF TG_OP='DELETE' THEN RAISE EXCEPTION 'Proposal history cannot be deleted' USING ERRCODE='23514'; END IF;
  restoring := current_user=session_user AND session_user=(SELECT pg_get_userbyid(relowner) FROM pg_class WHERE oid=TG_RELID)
    AND current_setting('app.estimate_evidence_restore_practice',true)=NEW.practice_id::text
    AND EXISTS(SELECT 1 FROM practices WHERE id=NEW.practice_id AND recovery_hold=true);
  IF NEW.snapshot->>'formatVersion' IS DISTINCT FROM '1' OR NEW.snapshot->>'invoiceId' IS DISTINCT FROM NEW.invoice_id::text
    OR NEW.snapshot->>'clientId' IS DISTINCT FROM NEW.client_id::text
    OR (NEW.snapshot->>'patientId') IS DISTINCT FROM NEW.patient_id::text
    OR (NEW.snapshot->>'appointmentId') IS DISTINCT FROM NEW.appointment_id::text
    OR jsonb_typeof(NEW.snapshot->'items') IS DISTINCT FROM 'array'
    OR NEW.snapshot - ARRAY['formatVersion','invoiceId','clientId','patientId','appointmentId','practiceName','practicePhone','practiceEmail','clientName','patientName','currency','country','timezone','validUntil','taxRatePercent','taxBasis','subtotal','tax','total','items']::text[] <> '{}'::jsonb THEN
    RAISE EXCEPTION 'Proposal snapshot identity and fields must be explicit' USING ERRCODE='23514';
  END IF;
  IF NEW.previous_revision_id IS NULL THEN
    IF NEW.version<>1 THEN RAISE EXCEPTION 'First proposal must be version one' USING ERRCODE='23514'; END IF;
  ELSE
    SELECT * INTO previous FROM estimate_proposal_revisions WHERE id=NEW.previous_revision_id AND practice_id=NEW.practice_id AND invoice_id=NEW.invoice_id;
    IF NOT FOUND OR previous.version+1<>NEW.version OR previous.client_id<>NEW.client_id
      OR previous.patient_id IS DISTINCT FROM NEW.patient_id OR previous.appointment_id IS DISTINCT FROM NEW.appointment_id
      OR previous.created_at>NEW.created_at THEN RAISE EXCEPTION 'Proposal history must retain identity and sequence' USING ERRCODE='23514'; END IF;
  END IF;
  IF TG_OP='INSERT' AND restoring THEN RETURN NEW; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended(NEW.invoice_id::text,0));
  SELECT * INTO source FROM invoices WHERE id=NEW.invoice_id AND practice_id=NEW.practice_id FOR UPDATE;
  IF NOT FOUND OR source.deleted_at IS NOT NULL OR NOT source.is_estimate OR source.status NOT IN ('draft','sent') OR source.paid_amount<>0
    OR source.client_id<>NEW.client_id OR source.patient_id IS DISTINCT FROM NEW.patient_id OR source.appointment_id IS DISTINCT FROM NEW.appointment_id
    OR NOT EXISTS(SELECT 1 FROM clients WHERE id=NEW.client_id AND practice_id=NEW.practice_id AND deleted_at IS NULL)
    OR (NEW.patient_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM patients WHERE id=NEW.patient_id AND practice_id=NEW.practice_id AND client_id=NEW.client_id AND deleted_at IS NULL))
    OR NOT EXISTS(SELECT 1 FROM practices WHERE id=NEW.practice_id AND deleted_at IS NULL AND recovery_hold=false) THEN
    RAISE EXCEPTION 'Proposal requires an active unpaid estimate and owner' USING ERRCODE='23514';
  END IF;
  IF TG_OP='UPDATE' THEN
    IF (to_jsonb(NEW)-'published_at'-'published_by') IS DISTINCT FROM (to_jsonb(OLD)-'published_at'-'published_by')
      OR OLD.published_at IS NOT NULL OR NEW.published_at IS NULL OR NEW.published_by IS NULL
      OR NOT estimate_proposal_matches_invoice(NEW.id)
      OR EXISTS(SELECT 1 FROM estimate_proposal_revisions WHERE practice_id=NEW.practice_id AND invoice_id=NEW.invoice_id AND version>NEW.version)
      OR NOT EXISTS(SELECT 1 FROM users WHERE id=NEW.published_by AND practice_id=NEW.practice_id AND deleted_at IS NULL AND role IN ('admin','front_desk')) THEN
      RAISE EXCEPTION 'Review the current immutable proposal before publication' USING ERRCODE='23514';
    END IF;
  ELSE
    IF NEW.published_at IS NOT NULL OR NEW.published_by IS NOT NULL
      OR NOT EXISTS(SELECT 1 FROM users WHERE id=NEW.created_by AND practice_id=NEW.practice_id AND deleted_at IS NULL AND role IN ('admin','front_desk'))
      OR EXISTS(SELECT 1 FROM estimate_proposal_revisions WHERE practice_id=NEW.practice_id AND invoice_id=NEW.invoice_id AND version>=NEW.version) THEN
      RAISE EXCEPTION 'A new proposal requires an authorized author and next version' USING ERRCODE='23514';
    END IF;
  END IF;
  RETURN NEW;
END; $$;
--> statement-breakpoint
CREATE TRIGGER estimate_revision_evidence BEFORE INSERT OR UPDATE OR DELETE ON estimate_proposal_revisions FOR EACH ROW EXECUTE FUNCTION preserve_estimate_revision();
--> statement-breakpoint
CREATE FUNCTION preserve_estimate_decision() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE revision estimate_proposal_revisions%ROWTYPE; restoring boolean;
BEGIN
  IF TG_OP<>'INSERT' THEN RAISE EXCEPTION 'Owner proposal responses are immutable' USING ERRCODE='23514'; END IF;
  SELECT * INTO revision FROM estimate_proposal_revisions WHERE id=NEW.revision_id AND practice_id=NEW.practice_id AND invoice_id=NEW.invoice_id;
  IF NOT FOUND OR revision.client_id<>NEW.client_id OR revision.content_hash<>NEW.content_hash OR revision.published_at IS NULL
    OR NEW.decided_at<revision.created_at OR (NEW.source='owner_portal' AND NEW.decided_at<revision.published_at) THEN
    RAISE EXCEPTION 'Response must identify its published proposal exactly' USING ERRCODE='23514';
  END IF;
  restoring := current_user=session_user AND session_user=(SELECT pg_get_userbyid(relowner) FROM pg_class WHERE oid=TG_RELID)
    AND current_setting('app.estimate_evidence_restore_practice',true)=NEW.practice_id::text
    AND EXISTS(SELECT 1 FROM practices WHERE id=NEW.practice_id AND recovery_hold=true);
  IF restoring THEN RETURN NEW; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended(NEW.invoice_id::text,0));
  IF NOT EXISTS(SELECT 1 FROM invoices WHERE id=NEW.invoice_id AND practice_id=NEW.practice_id AND client_id=NEW.client_id AND deleted_at IS NULL AND is_estimate=true AND status IN ('draft','sent') AND paid_amount=0)
    OR NOT estimate_proposal_matches_invoice(NEW.revision_id)
    OR EXISTS(SELECT 1 FROM estimate_proposal_revisions WHERE practice_id=NEW.practice_id AND invoice_id=NEW.invoice_id AND version>revision.version)
    OR NOT EXISTS(SELECT 1 FROM practices WHERE id=NEW.practice_id AND deleted_at IS NULL AND recovery_hold=false)
    OR NOT EXISTS(SELECT 1 FROM clients WHERE id=NEW.client_id AND practice_id=NEW.practice_id AND deleted_at IS NULL)
    OR (NEW.source='staff_recorded' AND NOT EXISTS(SELECT 1 FROM users WHERE id=NEW.recorded_by AND practice_id=NEW.practice_id AND deleted_at IS NULL AND role IN ('admin','front_desk')))
    OR (NEW.source='owner_portal' AND NOT EXISTS(SELECT 1 FROM portal_sessions WHERE id=NEW.portal_session_id AND practice_id=NEW.practice_id AND client_id=NEW.client_id AND revoked_at IS NULL AND expires_at>clock_timestamp())) THEN
    RAISE EXCEPTION 'Response requires the current available proposal and authorized actor' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END; $$;
--> statement-breakpoint
CREATE TRIGGER estimate_decision_evidence BEFORE INSERT OR UPDATE OR DELETE ON estimate_proposal_decisions FOR EACH ROW EXECUTE FUNCTION preserve_estimate_decision();
--> statement-breakpoint
CREATE FUNCTION preserve_invoice_estimate_acceptance() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE revision estimate_proposal_revisions%ROWTYPE; response estimate_proposal_decisions%ROWTYPE; restoring boolean;
BEGIN
  IF TG_OP='UPDATE' THEN
    IF OLD.accepted_estimate_revision_id IS NOT NULL AND (NEW.accepted_estimate_revision_id IS DISTINCT FROM OLD.accepted_estimate_revision_id OR NEW.accepted_estimate_decision_id IS DISTINCT FROM OLD.accepted_estimate_decision_id) THEN
      RAISE EXCEPTION 'Converted invoice acceptance cannot be replaced' USING ERRCODE='23514';
    END IF;
    IF EXISTS(SELECT 1 FROM estimate_proposal_revisions WHERE invoice_id=OLD.id AND practice_id=OLD.practice_id) AND (NEW.client_id<>OLD.client_id OR NEW.patient_id IS DISTINCT FROM OLD.patient_id OR NEW.appointment_id IS DISTINCT FROM OLD.appointment_id) THEN
      RAISE EXCEPTION 'Proposal owner and visit identity cannot be rewritten' USING ERRCODE='23514';
    END IF;
    IF NEW.accepted_estimate_revision_id IS NOT DISTINCT FROM OLD.accepted_estimate_revision_id AND NEW.accepted_estimate_decision_id IS NOT DISTINCT FROM OLD.accepted_estimate_decision_id THEN RETURN NEW; END IF;
  END IF;
  IF NEW.accepted_estimate_revision_id IS NULL AND NEW.accepted_estimate_decision_id IS NULL THEN RETURN NEW; END IF;
  SELECT * INTO revision FROM estimate_proposal_revisions WHERE id=NEW.accepted_estimate_revision_id AND practice_id=NEW.practice_id AND invoice_id=NEW.id;
  SELECT * INTO response FROM estimate_proposal_decisions WHERE id=NEW.accepted_estimate_decision_id AND practice_id=NEW.practice_id AND invoice_id=NEW.id;
  IF revision.id IS NULL OR response.id IS NULL OR response.revision_id<>revision.id OR response.content_hash<>revision.content_hash OR response.decision<>'accepted'
    OR NEW.is_estimate OR revision.client_id<>NEW.client_id OR revision.patient_id IS DISTINCT FROM NEW.patient_id OR revision.appointment_id IS DISTINCT FROM NEW.appointment_id THEN
    RAISE EXCEPTION 'Conversion must retain the exact accepted owner proposal' USING ERRCODE='23514';
  END IF;
  restoring := current_user=session_user AND session_user=(SELECT pg_get_userbyid(relowner) FROM pg_class WHERE oid=TG_RELID)
    AND current_setting('app.estimate_evidence_restore_practice',true)=NEW.practice_id::text
    AND EXISTS(SELECT 1 FROM practices WHERE id=NEW.practice_id AND recovery_hold=true);
  IF restoring THEN RETURN NEW; END IF;
  IF TG_OP<>'UPDATE' OR NOT OLD.is_estimate OR NOT estimate_proposal_matches_invoice(revision.id)
    OR EXISTS(SELECT 1 FROM estimate_proposal_revisions WHERE practice_id=NEW.practice_id AND invoice_id=NEW.id AND version>revision.version) THEN
    RAISE EXCEPTION 'Only the current accepted estimate can be converted' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END; $$;
--> statement-breakpoint
CREATE TRIGGER invoice_estimate_acceptance BEFORE INSERT OR UPDATE ON invoices FOR EACH ROW EXECUTE FUNCTION preserve_invoice_estimate_acceptance();
