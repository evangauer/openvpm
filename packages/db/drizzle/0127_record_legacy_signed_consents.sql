-- The first e-sign version saved the signed PDF, but not its fingerprint. 0102
-- could not fill in the file record for those forms and left them protected in
-- place, so a restore refuses the whole backup of a clinic that has one.
--
-- This is the one way to complete such a record. It runs in system context
-- only, once per form, and only fills in empty fields: the wording, signer,
-- dates and PDF stay as they were signed. The caller must first prove that the
-- stored PDF is the one from the signing. A note in the clinic's audit log is
-- part of the same change, so the record cannot be completed without one.
CREATE OR REPLACE FUNCTION public.record_legacy_signed_consent_file(
  p_practice_id uuid,
  p_consent_request_id uuid,
  p_file_id uuid,
  p_expected_file_key text,
  p_expected_size integer,
  p_checksum text,
  p_object_stored_at timestamptz,
  p_object_etag text,
  p_object_version_id text
) RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $fn$
DECLARE
  form record;
BEGIN
  IF NOT public.app_rls_bypass() THEN RETURN false; END IF;
  IF p_expected_file_key IS NULL
     OR p_expected_size IS NULL
     OR p_expected_size <= 0
     OR p_checksum IS NULL
     OR p_checksum !~ '^[0-9a-f]{64}$'
     OR p_object_stored_at IS NULL
  THEN RETURN false; END IF;

  SELECT consent.id, consent.patient_id, consent.appointment_id
  INTO form
  FROM public.consent_requests AS consent
  WHERE consent.id = p_consent_request_id
    AND consent.practice_id = p_practice_id
    AND consent.file_id = p_file_id
    AND consent.status = 'signed'
    AND consent.deleted_at IS NULL
    AND consent.signature_method IS NULL
    AND consent.signer_attestation_version IS NULL
    AND consent.document_render_version IS NULL
    AND consent.signed_file_key IS NULL
    AND consent.signed_file_checksum_sha256 IS NULL
    AND consent.signed_file_size_bytes IS NULL
    AND consent.signed_file_object_etag IS NULL
    AND consent.signed_file_object_version_id IS NULL
  FOR UPDATE;
  IF NOT FOUND THEN RETURN false; END IF;

  UPDATE public.files AS file
  SET checksum_sha256 = p_checksum,
      source = 'consent_signature',
      idempotency_key = form.id,
      storage_status = 'available',
      storage_verified_at = pg_catalog.clock_timestamp(),
      object_etag = p_object_etag,
      object_version_id = p_object_version_id
  WHERE file.id = p_file_id
    AND file.practice_id = p_practice_id
    AND file.file_key = p_expected_file_key
    AND file.file_size_bytes = p_expected_size
    AND file.checksum_sha256 IS NULL
    AND file.source IS NULL
    AND file.idempotency_key IS NULL
    AND file.storage_status = 'unverified'
    AND file.deleted_at IS NULL
    AND file.category = 'consents'
    AND file.mime_type = 'application/pdf'
    AND file.entity_type = 'patient'
    AND file.entity_id = form.patient_id
    AND file.patient_id = form.patient_id
    AND file.appointment_id IS NOT DISTINCT FROM form.appointment_id;
  IF NOT FOUND THEN RETURN false; END IF;

  -- The deferred binding guard from 0103 checks both rows again at commit.
  UPDATE public.consent_requests AS consent
  SET signed_file_key = p_expected_file_key,
      signed_file_checksum_sha256 = p_checksum,
      signed_file_size_bytes = p_expected_size,
      signed_file_object_etag = p_object_etag,
      signed_file_object_version_id = p_object_version_id
  WHERE consent.id = form.id;

  INSERT INTO public.audit_log (
    practice_id, user_id, action, entity_type, entity_id, changes
  ) VALUES (
    p_practice_id, NULL, 'record_signed_file', 'consent', form.id,
    pg_catalog.jsonb_build_object(
      'actorType', 'system',
      'provenance', 'legacy_signed_consent_repair',
      'fileId', p_file_id,
      'checksumSha256', p_checksum,
      'fileSizeBytes', p_expected_size,
      'objectStoredAt', p_object_stored_at
    )
  );

  -- Undoing a repair keeps its event, so a second repair may meet it again.
  INSERT INTO public.file_storage_events (
    practice_id, file_id, storage_target, event_key, operation_id, event_kind,
    previous_status, next_status, observed_checksum_sha256,
    expected_file_size_bytes, observed_file_size_bytes, object_etag,
    object_version_id
  ) VALUES (
    p_practice_id, p_file_id, 'primary',
    'primary:' || p_file_id::text || ':' || p_checksum || ':legacy-recorded',
    pg_catalog.gen_random_uuid(), 'primary_recorded', 'unverified',
    'available', p_checksum, p_expected_size, p_expected_size, p_object_etag,
    p_object_version_id
  )
  ON CONFLICT (event_key) DO NOTHING;

  RETURN true;
END
$fn$;--> statement-breakpoint

REVOKE ALL ON FUNCTION public.record_legacy_signed_consent_file(uuid,uuid,uuid,text,integer,text,timestamptz,text,text)
  FROM PUBLIC;--> statement-breakpoint

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'anon') THEN
    REVOKE ALL ON FUNCTION public.record_legacy_signed_consent_file(uuid,uuid,uuid,text,integer,text,timestamptz,text,text) FROM anon;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'authenticated') THEN
    REVOKE ALL ON FUNCTION public.record_legacy_signed_consent_file(uuid,uuid,uuid,text,integer,text,timestamptz,text,text) FROM authenticated;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'openpims_app') THEN
    GRANT EXECUTE ON FUNCTION public.record_legacy_signed_consent_file(uuid,uuid,uuid,text,integer,text,timestamptz,text,text) TO openpims_app;
  END IF;
END
$$;
