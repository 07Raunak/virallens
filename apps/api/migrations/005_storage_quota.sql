ALTER TABLE public.document_versions
  ADD COLUMN IF NOT EXISTS byte_size bigint NOT NULL DEFAULT 0;

CREATE INDEX IF NOT EXISTS document_versions_user_id_idx
  ON public.document_versions(user_id);
