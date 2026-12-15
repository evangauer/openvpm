-- All attempts on the last 14 complete UTC days. Exclude today while the
-- scheduled job may still be running. A missing row means no retained evidence.
WITH days AS (
  SELECT (now() AT TIME ZONE 'UTC')::date - n AS run_date_utc
  FROM generate_series(1, 14) AS offsets(n)
)
SELECT d.run_date_utc, r.completed_at, coalesce(r.status::text, 'missing') AS status,
       r.practices, r.primary_verified, r.primary_failed, r.replica_enabled,
       r.replica_required, r.replica_verified, r.replica_failed, r.oversized,
       r.near_limit, r.max_export_bytes
FROM days d
LEFT JOIN public.backup_runs r USING (run_date_utc)
-- Never present rows hidden by tenant RLS as 14 missing runs.
WHERE NOT row_security_active('public.backup_runs'::regclass) OR public.app_rls_bypass()
ORDER BY d.run_date_utc DESC, r.completed_at DESC, r.id DESC;
