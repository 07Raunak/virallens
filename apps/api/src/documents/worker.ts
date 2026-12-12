import { randomUUID } from 'node:crypto';
import pLimit from 'p-limit';

import { appPool, withUser } from '../db.js';
import { env } from '../env.js';
import { AppError } from '../errors.js';
import {
  ProviderConfigurationError,
  ProviderRateLimitError,
  ProviderUnavailableError,
  type ProviderSet,
} from '../providers/contracts.js';
import { deleteStoredUpload, readStoredUpload } from './storage.js';
import { parseDocument, type ParsedChunk } from './processing.js';
import type { UploadFileKind } from './file-validation.js';

type ClaimedJob = {
  job_id: string;
  user_id: string;
  document_version_id: string;
  attempts: number;
  max_attempts: number;
  payload: Record<string, unknown>;
};

type VersionToProcess = {
  document_id: string;
  document_name: string;
  storage_path: string;
  content_hash: string;
  status: string;
  version_number: number;
};

function errorDetail(error: unknown): string {
  if (!(error instanceof Error)) return 'unknown';
  const cause = (error as { cause?: unknown }).cause;
  if (cause instanceof Error) return `${error.message} (${cause.message.slice(0, 300)})`;
  return error.message.slice(0, 300);
}

function errorCode(error: unknown): string {
  if (error instanceof AppError) return error.code;
  if (
    error instanceof ProviderRateLimitError ||
    error instanceof ProviderUnavailableError ||
    error instanceof ProviderConfigurationError
  ) {
    return error.code;
  }
  return 'INGESTION_FAILED';
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new AppError('PARSE_TIMEOUT', 422)), timeoutMs);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

function serializeVector(values: number[], dimensions: number): string {
  if (values.length !== dimensions || values.some((value) => !Number.isFinite(value))) {
    throw new AppError('EMBEDDING_DIMENSION_MISMATCH', 500);
  }
  return `[${values.join(',')}]`;
}

async function createEmbeddings(
  providers: ProviderSet,
  chunks: ParsedChunk[],
): Promise<number[][]> {
  const batches: string[][] = [];
  for (let index = 0; index < chunks.length; index += env.EMBEDDING_BATCH_SIZE) {
    batches.push(
      chunks.slice(index, index + env.EMBEDDING_BATCH_SIZE).map((chunk) => chunk.content),
    );
  }
  const limit = pLimit(env.MAX_EMBEDDING_CONCURRENCY);
  const embeddings = await Promise.all(
    batches.map((batch) => limit(() => providers.embeddings.embedDocuments(batch))),
  );
  const flattened = embeddings.flat();
  if (flattened.length !== chunks.length) throw new AppError('EMBEDDING_DIMENSION_MISMATCH', 500);
  flattened.forEach((vector) => serializeVector(vector, env.EMBEDDING_DIMENSION));
  return flattened;
}

async function getVersion(userId: string, versionId: string): Promise<VersionToProcess> {
  return withUser(userId, async (client) => {
    const result = await client.query<VersionToProcess>(
      `SELECT v.document_id, d.name AS document_name, v.storage_path, v.content_hash, v.status,
              v.version_number
       FROM document_versions AS v
       JOIN documents AS d ON d.id = v.document_id AND d.user_id = v.user_id
       WHERE v.user_id = $1 AND v.id = $2`,
      [userId, versionId],
    );
    const version = result.rows[0];
    if (!version) throw new AppError('DOCUMENT_NOT_FOUND', 404);
    return version;
  });
}

async function failJob(job: ClaimedJob, code: string, retryable: boolean): Promise<void> {
  const exhausted = job.attempts >= job.max_attempts || !retryable;
  const nextDelay = env.JOB_BACKOFF_BASE_MS * 2 ** Math.max(0, job.attempts - 1);

  await withUser(job.user_id, async (client) => {
    await client.query(
      `UPDATE jobs
       SET status = $3, error_code = $4, available_at = $5,
           locked_at = NULL, locked_by = NULL, updated_at = now()
       WHERE user_id = $1 AND id = $2`,
      [
        job.user_id,
        job.job_id,
        exhausted ? 'failed' : 'queued',
        code,
        new Date(Date.now() + nextDelay),
      ],
    );
    await client.query(
      `UPDATE document_versions SET status = $3, error_code = $4
       WHERE user_id = $1 AND id = $2`,
      [job.user_id, job.document_version_id, exhausted ? 'failed' : 'queued', code],
    );
  });

  if (exhausted) {
    const version = await getVersion(job.user_id, job.document_version_id).catch(() => undefined);
    await deleteStoredUpload(version?.storage_path);
  }
}

async function finishIngestion(
  job: ClaimedJob,
  version: VersionToProcess,
  parsed: Awaited<ReturnType<typeof parseDocument>>,
  embeddings: number[][],
): Promise<void> {
  let oldStoragePath: string | null = null;
  let stale = false;
  await withUser(job.user_id, async (client) => {
    const document = await client.query<{
      current_version_id: string | null;
      current_version_number: number | null;
    }>(
      `SELECT d.current_version_id, current.version_number AS current_version_number
       FROM documents AS d
       LEFT JOIN document_versions AS current
         ON current.user_id = d.user_id AND current.id = d.current_version_id
       WHERE d.user_id = $1 AND d.id = $2
       FOR UPDATE OF d`,
      [job.user_id, version.document_id],
    );
    if (document.rowCount === 0) throw new AppError('DOCUMENT_NOT_FOUND', 404);

    const currentVersionNumber = document.rows[0]!.current_version_number;
    if (currentVersionNumber !== null && currentVersionNumber > version.version_number) {
      // A newer version finished first; discard this older upload without touching the
      // active version. Deleting the row cascades its chunks and job.
      await client.query('DELETE FROM document_versions WHERE user_id = $1 AND id = $2', [
        job.user_id,
        job.document_version_id,
      ]);
      stale = true;
      return;
    }

    for (let index = 0; index < parsed.chunks.length; index += 1) {
      const chunk = parsed.chunks[index]!;
      const vector = serializeVector(embeddings[index]!, env.EMBEDDING_DIMENSION);
      await client.query(
        `INSERT INTO chunks
          (user_id, document_version_id, page_start, page_end, chunk_type, content, embedding, tsv, position, low_confidence)
         VALUES ($1, $2, $3, $4, $5, $6, $7::vector, to_tsvector('simple', $6), $8, $9)`,
        [
          job.user_id,
          job.document_version_id,
          chunk.pageStart,
          chunk.pageEnd,
          chunk.chunkType,
          chunk.content,
          vector,
          index,
          chunk.lowConfidence,
        ],
      );
    }

    const previousVersionId = document.rows[0]!.current_version_id;
    await client.query(
      `UPDATE document_versions SET status = 'ready', error_code = NULL, page_count = $3
       WHERE user_id = $1 AND id = $2`,
      [job.user_id, job.document_version_id, parsed.pageCount],
    );
    await client.query(
      'UPDATE documents SET current_version_id = $3 WHERE user_id = $1 AND id = $2',
      [job.user_id, version.document_id, job.document_version_id],
    );
    await client.query(
      `UPDATE jobs SET status = 'completed', error_code = NULL, locked_at = NULL,
          locked_by = NULL, updated_at = now()
       WHERE user_id = $1 AND id = $2`,
      [job.user_id, job.job_id],
    );

    if (previousVersionId && previousVersionId !== job.document_version_id) {
      const previous = await client.query<{ storage_path: string }>(
        'SELECT storage_path FROM document_versions WHERE user_id = $1 AND id = $2',
        [job.user_id, previousVersionId],
      );
      oldStoragePath = previous.rows[0]?.storage_path ?? null;
      await client.query('DELETE FROM document_versions WHERE user_id = $1 AND id = $2', [
        job.user_id,
        previousVersionId,
      ]);
    }
  });
  await deleteStoredUpload(stale ? version.storage_path : oldStoragePath);
}

export async function processNextIngestion(providers: ProviderSet): Promise<boolean> {
  const claimed = await appPool.query<ClaimedJob>('SELECT * FROM public.claim_ingest_job($1, $2)', [
    randomUUID(),
    Math.ceil(env.JOB_LOCK_TIMEOUT_MS / 1000),
  ]);
  const job = claimed.rows[0];
  if (!job) return false;
  if (job.attempts > job.max_attempts) {
    await failJob(job, 'WORKER_RETRIES_EXHAUSTED', false);
    return true;
  }

  try {
    const version = await getVersion(job.user_id, job.document_version_id);
    await withUser(job.user_id, (client) =>
      client.query(
        `UPDATE document_versions SET status = 'processing', error_code = NULL
         WHERE user_id = $1 AND id = $2`,
        [job.user_id, job.document_version_id],
      ),
    );
    const bytes = await readStoredUpload(version.storage_path);
    const kind = job.payload.fileKind as UploadFileKind;
    const parseTask = parseDocument(bytes, kind, version.document_name, providers.transcriber);
    const parsed = await withTimeout(parseTask, env.PARSE_TIMEOUT_MS);
    if (parsed.chunks.length === 0) throw new AppError('NO_EXTRACTABLE_TEXT', 422);
    const embeddings = await createEmbeddings(providers, parsed.chunks);
    await finishIngestion(job, version, parsed, embeddings);
  } catch (error) {
    const code = errorCode(error);
    process.stderr.write(`Ingestion failed: ${code} :: ${errorDetail(error)}\n`);
    const retryable =
      error instanceof ProviderRateLimitError ||
      error instanceof ProviderUnavailableError ||
      code === 'WORKER_INTERRUPTED';
    await failJob(job, code, retryable);
  }
  return true;
}

export function startIngestionWorker(providers: ProviderSet): () => void {
  let stopped = false;
  let working = false;
  const poll = async (): Promise<void> => {
    if (stopped || working) return;
    working = true;
    try {
      await processNextIngestion(providers);
    } catch (error) {
      process.stderr.write(
        `Ingestion worker failed: ${error instanceof Error ? error.name : 'UnknownError'}\n`,
      );
    } finally {
      working = false;
    }
  };
  const timer = setInterval(() => void poll(), env.JOB_POLL_INTERVAL_MS);
  timer.unref();
  void poll();
  return () => {
    stopped = true;
    clearInterval(timer);
  };
}
