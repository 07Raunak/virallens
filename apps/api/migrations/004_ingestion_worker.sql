DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'virallens_ingest_worker') THEN
    CREATE ROLE virallens_ingest_worker
      NOLOGIN NOSUPERUSER BYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION;
  ELSE
    ALTER ROLE virallens_ingest_worker
      NOLOGIN NOSUPERUSER BYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION;
  END IF;
END
$$;

CREATE OR REPLACE FUNCTION public.claim_ingest_job(p_worker_id text, p_lock_timeout_seconds integer)
RETURNS TABLE (
  job_id uuid,
  user_id uuid,
  document_version_id uuid,
  attempts integer,
  max_attempts integer,
  payload jsonb
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
BEGIN
  UPDATE public.jobs AS stale
  SET status = 'queued', locked_at = NULL, locked_by = NULL,
      error_code = 'WORKER_INTERRUPTED', available_at = now(), updated_at = now()
  WHERE stale.status = 'processing'
    AND stale.user_id IS NOT NULL
    AND stale.locked_at < now() - make_interval(secs => p_lock_timeout_seconds);

  RETURN QUERY
  WITH candidate AS (
    SELECT j.id
    FROM public.jobs AS j
    WHERE j.job_type = 'ingest'
      AND j.status = 'queued'
      AND j.user_id IS NOT NULL
      AND j.available_at <= now()
    ORDER BY j.available_at, j.created_at
    FOR UPDATE SKIP LOCKED
    LIMIT 1
  )
  UPDATE public.jobs AS j
  SET status = 'processing', attempts = j.attempts + 1,
      locked_at = now(), locked_by = p_worker_id,
      error_code = NULL, updated_at = now()
  FROM candidate
  WHERE j.id = candidate.id
  RETURNING j.id, j.user_id, j.document_version_id, j.attempts, j.max_attempts, j.payload;
END
$$;

REVOKE ALL ON FUNCTION public.claim_ingest_job(text, integer) FROM PUBLIC;
REVOKE ALL ON ALL TABLES IN SCHEMA public FROM virallens_ingest_worker;
GRANT SELECT, UPDATE ON TABLE public.jobs TO virallens_ingest_worker;
GRANT USAGE, CREATE ON SCHEMA public TO virallens_ingest_worker;
ALTER FUNCTION public.claim_ingest_job(text, integer) OWNER TO virallens_ingest_worker;
REVOKE CREATE ON SCHEMA public FROM virallens_ingest_worker;
GRANT EXECUTE ON FUNCTION public.claim_ingest_job(text, integer) TO virallens_app;