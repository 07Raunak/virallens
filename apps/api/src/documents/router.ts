import crypto from 'node:crypto';
import express from 'express';
import { ipKeyGenerator, rateLimit } from 'express-rate-limit';
import multer from 'multer';
import path from 'node:path';
import { z } from 'zod';

import { requireCsrf, requireSession, type AuthenticatedRequest } from '../auth/middleware.js';
import { withUser } from '../db.js';
import { env } from '../env.js';
import { AppError, friendlyMessage } from '../errors.js';
import { storeUpload, deleteStoredUpload } from './storage.js';
import { validateUpload } from './file-validation.js';

function userRateLimit(maxRequests: number) {
  return rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: maxRequests,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    keyGenerator: (req) => {
      const userId = (req as AuthenticatedRequest).userId;
      return userId ? `user:${userId}` : ipKeyGenerator(req.ip ?? '0.0.0.0');
    },
    handler: (_req, res) => {
      res.status(429).json({
        error: {
          code: 'RATE_LIMITED',
          message: 'You have reached the request limit. Try again in 15 minutes.',
        },
      });
    },
  });
}

function safeDocumentName(originalName: string): string {
  const name = path
    .basename(originalName)
    .normalize('NFC')
    .replace(/[<>:"/\\|?*]/gu, '')
    .replace(/\p{Cc}/gu, '')
    .trim();
  if (!name || name.length > 200) throw new AppError('INVALID_FILE_NAME', 400);
  return name;
}

function documentIdParam(value: string | string[] | undefined): string {
  const parsed = z.string().uuid().safeParse(value);
  if (!parsed.success) throw new AppError('DOCUMENT_NOT_FOUND', 404);
  return parsed.data;
}

function extensionFor(kind: 'pdf' | 'docx' | 'txt'): string {
  return kind === 'pdf' ? '.pdf' : kind === 'docx' ? '.docx' : '.txt';
}

export function createDocumentsRouter(options: { uploadLimit?: number } = {}): express.Router {
  const router = express.Router();
  const receiveUpload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: env.MAX_UPLOAD_BYTES, files: 1, fields: 2 },
  });
  const uploadLimiter = userRateLimit(options.uploadLimit ?? env.UPLOAD_RATE_LIMIT_PER_15_MIN);

  router.get('/', requireSession, async (req: AuthenticatedRequest, res, next) => {
    try {
      const userId = req.userId!;
      const result = await withUser(userId, (client) =>
        client.query(
          `SELECT d.id, d.name, d.created_at, d.current_version_id,
            latest.version_number, latest.status, latest.error_code,
            latest.page_count, latest.uploaded_at,
            current.version_number AS current_version_number,
            current.uploaded_at AS current_uploaded_at
         FROM documents AS d
         LEFT JOIN LATERAL (
           SELECT v.version_number, v.status, v.error_code, v.page_count, v.uploaded_at
           FROM document_versions AS v
           WHERE v.user_id = d.user_id AND v.document_id = d.id
           ORDER BY v.version_number DESC LIMIT 1
         ) AS latest ON true
         LEFT JOIN document_versions AS current
           ON current.user_id = d.user_id AND current.id = d.current_version_id
         WHERE d.user_id = $1
         ORDER BY d.created_at DESC`,
          [userId],
        ),
      );
      res.json({
        documents: result.rows.map((row) => ({
          ...row,
          error_message: friendlyMessage(row.error_code),
        })),
      });
    } catch (error) {
      next(error);
    }
  });

  router.get('/:id', requireSession, async (req: AuthenticatedRequest, res, next) => {
    try {
      const userId = req.userId!;
      const documentId = documentIdParam(req.params.id);
      const result = await withUser(userId, (client) =>
        client.query(
          `SELECT d.id, d.name, d.created_at, d.current_version_id,
            latest.version_number, latest.status, latest.error_code,
            latest.page_count, latest.uploaded_at,
            current.version_number AS current_version_number,
            current.uploaded_at AS current_uploaded_at
         FROM documents AS d
         LEFT JOIN LATERAL (
           SELECT v.version_number, v.status, v.error_code, v.page_count, v.uploaded_at
           FROM document_versions AS v
           WHERE v.user_id = d.user_id AND v.document_id = d.id
           ORDER BY v.version_number DESC LIMIT 1
         ) AS latest ON true
         LEFT JOIN document_versions AS current
           ON current.user_id = d.user_id AND current.id = d.current_version_id
         WHERE d.user_id = $1 AND d.id = $2`,
          [userId, documentId],
        ),
      );
      const document = result.rows[0];
      if (!document) throw new AppError('DOCUMENT_NOT_FOUND', 404);
      res.json({ document: { ...document, error_message: friendlyMessage(document.error_code) } });
    } catch (error) {
      next(error);
    }
  });

  router.delete(
    '/:id',
    requireSession,
    requireCsrf,
    async (req: AuthenticatedRequest, res, next) => {
      try {
        const userId = req.userId!;
        const documentId = documentIdParam(req.params.id);
        const storagePaths = await withUser(userId, async (client) => {
          const document = await client.query(
            'SELECT id FROM documents WHERE user_id = $1 AND id = $2 FOR UPDATE',
            [userId, documentId],
          );
          if (document.rowCount === 0) throw new AppError('DOCUMENT_NOT_FOUND', 404);
          const versions = await client.query<{ id: string; storage_path: string }>(
            'SELECT id, storage_path FROM document_versions WHERE user_id = $1 AND document_id = $2',
            [userId, documentId],
          );
          const versionIds = versions.rows.map((row) => row.id);

          // Assistant messages keep derived quotes. Remove citations that point at this
          // document's chunks in the same transaction as the hard delete.
          if (versionIds.length > 0) {
            await client.query(
              `UPDATE messages AS m
               SET citations = COALESCE((
                 SELECT jsonb_agg(citation)
                 FROM jsonb_array_elements(m.citations) AS citation
                 WHERE NOT EXISTS (
                   SELECT 1 FROM chunks AS c
                   WHERE c.user_id = m.user_id
                     AND c.document_version_id = ANY($2::uuid[])
                     AND c.id::text = citation->>'chunk_id'
                 )
               ), '[]'::jsonb)
               WHERE m.user_id = $1
                 AND EXISTS (
                   SELECT 1
                   FROM jsonb_array_elements(m.citations) AS citation
                   JOIN chunks AS c
                     ON c.id::text = citation->>'chunk_id' AND c.user_id = m.user_id
                   WHERE c.user_id = $1 AND c.document_version_id = ANY($2::uuid[])
                 )`,
              [userId, versionIds],
            );
          }

          await client.query('DELETE FROM documents WHERE user_id = $1 AND id = $2', [
            userId,
            documentId,
          ]);
          return versions.rows.map((row) => row.storage_path);
        });
        await Promise.all(storagePaths.map(deleteStoredUpload));
        res.status(204).end();
      } catch (error) {
        next(error);
      }
    },
  );

  router.post(
    '/',
    requireSession,
    uploadLimiter,
    requireCsrf,
    receiveUpload.single('file'),
    async (req: AuthenticatedRequest, res, next) => {
      let storagePath: string | undefined;
      const stalePaths: string[] = [];
      try {
        const upload = req.file;
        if (!upload) throw new AppError('EMPTY_FILE', 400);
        const kind = await validateUpload(upload.buffer, upload.originalname);
        const documentName = safeDocumentName(upload.originalname);
        const userId = req.userId!;
        const contentHash = crypto.createHash('sha256').update(upload.buffer).digest('hex');
        storagePath = await storeUpload(userId, extensionFor(kind), upload.buffer);

        const created = await withUser(userId, async (client) => {
          const duplicate = await client.query(
            `SELECT id FROM document_versions
             WHERE user_id = $1 AND content_hash = $2 AND status <> 'failed'
             LIMIT 1`,
            [userId, contentHash],
          );
          if (duplicate.rowCount !== 0) throw new AppError('DUPLICATE_DOCUMENT', 409);

          const failed = await client.query<{ storage_path: string }>(
            `DELETE FROM document_versions
             WHERE user_id = $1 AND content_hash = $2 AND status = 'failed'
             RETURNING storage_path`,
            [userId, contentHash],
          );
          stalePaths.push(...failed.rows.map((row) => row.storage_path));

          const usage = await client.query<{ used_bytes: string }>(
            `SELECT COALESCE(SUM(byte_size), 0)::bigint AS used_bytes
             FROM document_versions WHERE user_id = $1`,
            [userId],
          );
          if (
            Number(usage.rows[0]!.used_bytes) + upload.buffer.byteLength >
            env.MAX_USER_STORAGE_BYTES
          ) {
            throw new AppError('STORAGE_QUOTA_EXCEEDED', 413);
          }

          const documentId = crypto.randomUUID();
          const document = await client.query<{ id: string }>(
            `INSERT INTO documents (id, user_id, name) VALUES ($1, $2, $3)
         ON CONFLICT (user_id, name) DO UPDATE SET name = EXCLUDED.name
         RETURNING id`,
            [documentId, userId, documentName],
          );
          const logicalDocumentId = document.rows[0]!.id;
          const versionNumber = await client.query<{ version_number: number }>(
            `SELECT COALESCE(MAX(version_number), 0)::int + 1 AS version_number
         FROM document_versions WHERE user_id = $1 AND document_id = $2`,
            [userId, logicalDocumentId],
          );
          const versionId = crypto.randomUUID();
          await client.query(
            `INSERT INTO document_versions
          (id, user_id, document_id, version_number, content_hash, status, storage_path, byte_size)
         VALUES ($1, $2, $3, $4, $5, 'queued', $6, $7)`,
            [
              versionId,
              userId,
              logicalDocumentId,
              versionNumber.rows[0]!.version_number,
              contentHash,
              storagePath,
              upload.buffer.byteLength,
            ],
          );
          await client.query(
            `INSERT INTO jobs (user_id, document_version_id, job_type, status, max_attempts, payload)
         VALUES ($1, $2, 'ingest', 'queued', $3, $4::jsonb)`,
            [userId, versionId, env.JOB_MAX_ATTEMPTS, JSON.stringify({ fileKind: kind })],
          );
          return {
            documentId: logicalDocumentId,
            versionId,
            versionNumber: versionNumber.rows[0]!.version_number,
          };
        });

        await Promise.all(stalePaths.map(deleteStoredUpload));
        res.status(202).json({
          document_id: created.documentId,
          version_id: created.versionId,
          version: created.versionNumber,
          status: 'queued',
        });
      } catch (error) {
        await deleteStoredUpload(storagePath);
        if (error instanceof AppError) {
          res.status(error.status).json({ error: { code: error.code, message: error.message } });
          return;
        }
        next(error);
      }
    },
  );

  return router;
}
