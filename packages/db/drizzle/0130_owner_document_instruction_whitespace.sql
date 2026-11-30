-- Match ECMAScript String.trim for reviewed owner instruction lines.
CREATE FUNCTION owner_document_trim(value text) RETURNS text LANGUAGE sql IMMUTABLE STRICT AS $$ SELECT btrim(value,chr(9) || chr(10) || chr(11) || chr(12) || chr(13) || chr(32) || chr(160) || chr(5760) || chr(8192) || chr(8193) || chr(8194) || chr(8195) || chr(8196) || chr(8197) || chr(8198) || chr(8199) || chr(8200) || chr(8201) || chr(8202) || chr(8232) || chr(8233) || chr(8239) || chr(8287) || chr(12288) || chr(65279)); $$;
--> statement-breakpoint
-- The application and portable JSON preserve timestamps at millisecond precision.
CREATE OR REPLACE FUNCTION preserve_owner_document_evidence() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  previous owner_document_shares%ROWTYPE;
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Published owner document history cannot be deleted' USING ERRCODE = '23514';
  END IF;
  IF NEW.previous_share_id IS NULL THEN
    IF NEW.version <> 1 THEN RAISE EXCEPTION 'First publication must be version one' USING ERRCODE = '23514'; END IF;
  ELSE
    SELECT * INTO previous FROM owner_document_shares WHERE id = NEW.previous_share_id AND practice_id = NEW.practice_id;
    IF NOT FOUND OR previous.patient_id <> NEW.patient_id OR previous.client_id <> NEW.client_id
      OR previous.kind <> NEW.kind OR previous.closeout_id IS DISTINCT FROM NEW.closeout_id
      OR previous.file_id IS DISTINCT FROM NEW.file_id OR previous.appointment_id IS DISTINCT FROM NEW.appointment_id
      OR previous.version + 1 <> NEW.version OR previous.published_at > NEW.published_at THEN
      RAISE EXCEPTION 'Publication history must retain its exact source and identity' USING ERRCODE = '23514';
    END IF;
  END IF;
  IF NEW.kind = 'aftercare' AND (
    jsonb_typeof(NEW.snapshot) <> 'object' OR NEW.snapshot->>'formatVersion' IS DISTINCT FROM '1'
    OR NEW.snapshot->>'clinicalFinalizedAt' IS NULL
    OR (NEW.snapshot->>'clinicalFinalizedAt')::timestamptz <> NEW.source_finalized_at
    OR NEW.source_finalized_at > NEW.published_at
    OR NEW.snapshot - ARRAY['formatVersion','practiceName','practicePhone','practiceEmail','patientName','species','clientName','visitAt','timezone','clinicalFinalizedAt','clinicalFinalizerName','diagnosis','instructions','warningSigns','medications','followUpDate','followUpNotes']::text[] <> '{}'::jsonb
  ) THEN RAISE EXCEPTION 'Aftercare must retain an allowlisted finalized snapshot' USING ERRCODE = '23514'; END IF;
  IF NEW.kind = 'aftercare' THEN
    IF NOT (NEW.snapshot ?& ARRAY['formatVersion','practiceName','practicePhone','practiceEmail','patientName','species','clientName','visitAt','timezone','clinicalFinalizedAt','clinicalFinalizerName','diagnosis','instructions','warningSigns','medications','followUpDate','followUpNotes'])
      OR jsonb_typeof(NEW.snapshot->'instructions') IS DISTINCT FROM 'array'
      OR jsonb_typeof(NEW.snapshot->'medications') IS DISTINCT FROM 'array'
      OR EXISTS (SELECT 1 FROM unnest(ARRAY['practiceName','patientName','species','clientName','visitAt','clinicalFinalizedAt','clinicalFinalizerName']) key WHERE jsonb_typeof(NEW.snapshot->key) IS DISTINCT FROM 'string')
      OR EXISTS (SELECT 1 FROM unnest(ARRAY['practicePhone','practiceEmail','timezone','diagnosis','warningSigns','followUpDate','followUpNotes']) key WHERE jsonb_typeof(NEW.snapshot->key) NOT IN ('string','null')) THEN
      RAISE EXCEPTION 'Aftercare requires complete typed owner-facing fields' USING ERRCODE = '23514';
    END IF;
    IF EXISTS (SELECT 1 FROM jsonb_array_elements(NEW.snapshot->'instructions') value WHERE jsonb_typeof(value) <> 'string')
      OR EXISTS (SELECT 1 FROM jsonb_array_elements(NEW.snapshot->'medications') value WHERE jsonb_typeof(value) <> 'object'
        OR NOT (value ?& ARRAY['name','dosage','frequency','instructions'])
        OR value - ARRAY['name','dosage','frequency','instructions']::text[] <> '{}'::jsonb
        OR jsonb_typeof(value->'name') IS DISTINCT FROM 'string'
        OR jsonb_typeof(value->'dosage') IS DISTINCT FROM 'string'
        OR jsonb_typeof(value->'frequency') IS DISTINCT FROM 'string'
        OR jsonb_typeof(value->'instructions') NOT IN ('string','null')) THEN
      RAISE EXCEPTION 'Aftercare instructions and medications require typed allowlisted content' USING ERRCODE = '23514';
    END IF;
  END IF;
  -- Historical evidence may be inserted only by the DB owner during an explicit held-clinic restore.
  IF TG_OP = 'INSERT' AND current_user = session_user
    AND session_user = (SELECT pg_get_userbyid(relowner) FROM pg_class WHERE oid = TG_RELID)
    AND current_setting('app.owner_evidence_restore_practice',true) = NEW.practice_id::text
    AND EXISTS (SELECT 1 FROM practices WHERE id = NEW.practice_id AND recovery_hold = true) THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'UPDATE' THEN
    IF (to_jsonb(NEW) - 'revoked_at' - 'revoked_by' - 'revoke_reason') IS DISTINCT FROM
       (to_jsonb(OLD) - 'revoked_at' - 'revoked_by' - 'revoke_reason')
       OR OLD.revoked_at IS NOT NULL OR NEW.revoked_at IS NULL OR NEW.revoked_by IS NULL THEN
      RAISE EXCEPTION 'Published content is immutable; revoke and share a new version' USING ERRCODE = '23514';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM users WHERE id = NEW.revoked_by AND practice_id = NEW.practice_id AND deleted_at IS NULL AND role IN ('admin','veterinarian')) THEN
      RAISE EXCEPTION 'Revocation requires an authorized clinician' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.revoked_at IS NOT NULL OR NEW.revoked_by IS NOT NULL OR NEW.revoke_reason IS NOT NULL THEN
    RAISE EXCEPTION 'A new publication cannot begin revoked' USING ERRCODE = '23514';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM users WHERE id = NEW.published_by AND practice_id = NEW.practice_id AND deleted_at IS NULL AND role IN ('admin','veterinarian'))
    OR NOT EXISTS (SELECT 1 FROM patients WHERE id = NEW.patient_id AND practice_id = NEW.practice_id AND client_id = NEW.client_id AND deleted_at IS NULL)
    OR NOT EXISTS (SELECT 1 FROM clients WHERE id = NEW.client_id AND practice_id = NEW.practice_id AND deleted_at IS NULL)
    OR NOT EXISTS (SELECT 1 FROM practices WHERE id = NEW.practice_id AND deleted_at IS NULL AND recovery_hold = false) THEN
    RAISE EXCEPTION 'Publication requires an active clinician, patient and household' USING ERRCODE = '23514';
  END IF;
  IF NEW.appointment_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM appointments WHERE id = NEW.appointment_id AND practice_id = NEW.practice_id AND patient_id = NEW.patient_id AND client_id = NEW.client_id AND deleted_at IS NULL) THEN
    RAISE EXCEPTION 'Publication visit does not match the active patient' USING ERRCODE = '23514';
  END IF;
  IF NEW.kind = 'aftercare' AND NOT EXISTS (
    SELECT 1 FROM visit_closeouts c WHERE c.id = NEW.closeout_id AND c.practice_id = NEW.practice_id AND c.appointment_id = NEW.appointment_id AND date_trunc('milliseconds',c.clinical_finalized_at) = NEW.source_finalized_at AND c.deleted_at IS NULL
      AND (NEW.snapshot->>'clinicalFinalizerName') IS NOT DISTINCT FROM c.clinical_finalizer_name
      AND (NEW.snapshot->>'diagnosis') IS NOT DISTINCT FROM c.diagnosis_summary
      AND (NEW.snapshot->>'warningSigns') IS NOT DISTINCT FROM c.warning_signs
      AND (NEW.snapshot->>'followUpNotes') IS NOT DISTINCT FROM c.follow_up_notes
      AND NEW.snapshot->'instructions' = CASE WHEN nullif(c.discharge_instructions,'') IS NOT NULL THEN
        coalesce((SELECT jsonb_agg(owner_document_trim(line) ORDER BY ord) FROM regexp_split_to_table(c.discharge_instructions, E'\\n+') WITH ORDINALITY AS lines(line,ord) WHERE owner_document_trim(line) <> ''),'[]'::jsonb)
        WHEN nullif(c.no_instructions_reason,'') IS NOT NULL THEN jsonb_build_array('No additional home-care instructions: ' || c.no_instructions_reason) ELSE '[]'::jsonb END
      AND NEW.snapshot->'medications' = coalesce((SELECT jsonb_agg(jsonb_build_object('name',m->'medicationName','dosage',m->'dosage','frequency',m->'frequency','instructions',m->'instructions') ORDER BY ord) FROM jsonb_array_elements(c.medication_snapshot) WITH ORDINALITY AS meds(m,ord)),'[]'::jsonb)
  ) THEN
    RAISE EXCEPTION 'Review the current finalized handoff before publication' USING ERRCODE = '23514';
  END IF;
  IF NEW.kind = 'document' AND NOT EXISTS (SELECT 1 FROM files WHERE id = NEW.file_id AND practice_id = NEW.practice_id AND patient_id = NEW.patient_id
      AND appointment_id IS NOT DISTINCT FROM NEW.appointment_id AND deleted_at IS NULL AND storage_status = 'available'
      AND category IN ('documents','lab-results') AND file_key = NEW.file_key AND file_name = NEW.file_name
      AND mime_type = NEW.mime_type AND checksum_sha256 = NEW.file_checksum AND file_size_bytes = NEW.file_size_bytes
      AND object_version_id IS NOT DISTINCT FROM NEW.file_version_id) THEN
    RAISE EXCEPTION 'Review a verified matching file version before publication' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;
