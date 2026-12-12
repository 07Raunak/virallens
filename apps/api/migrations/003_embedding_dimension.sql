DROP INDEX IF EXISTS chunks_embedding_hnsw_idx;

ALTER TABLE public.chunks
  ALTER COLUMN embedding TYPE vector(768)
  USING NULL::vector(768);

ALTER TABLE public.chunks
  ADD COLUMN IF NOT EXISTS low_confidence boolean NOT NULL DEFAULT false;

CREATE INDEX chunks_embedding_hnsw_idx
  ON public.chunks USING hnsw (embedding vector_cosine_ops);