import crypto from 'node:crypto';
import argon2 from 'argon2';
import cookieParser from 'cookie-parser';
import cors from 'cors';
import express, { type NextFunction, type Request, type Response } from 'express';
import { rateLimit } from 'express-rate-limit';
import helmet from 'helmet';
import multer from 'multer';
import { z } from 'zod';
import { authCredentialsSchema } from '@virallens/shared';

import {
  csrfCookie,
  hashSessionToken,
  requireCsrf,
  requireSession,
  sessionCookie,
  type AuthenticatedRequest,
} from './auth/middleware.js';
import { createChatRouter } from './chat/router.js';
import { appPool, withUser } from './db.js';
import { createDocumentsRouter } from './documents/router.js';
import { deleteStoredUpload } from './documents/storage.js';
import { env } from './env.js';
import { AppError } from './errors.js';
import {
  ProviderConfigurationError,
  ProviderRateLimitError,
  ProviderUnavailableError,
  type ProviderSet,
} from './providers/contracts.js';
import { createProviders } from './providers/index.js';

const router = express.Router();
let dummyPasswordHash: Promise<string> | undefined;

function getDummyPasswordHash(): Promise<string> {
  dummyPasswordHash ??= argon2.hash(crypto.randomBytes(32).toString('base64url'), {
    type: argon2.argon2id,
  });
  return dummyPasswordHash;
}

function randomToken(): string {
  return crypto.randomBytes(32).toString('base64url');
}

function csrfCookieOptions() {
  return {
    httpOnly: false,
    sameSite: 'lax' as const,
    secure: env.NODE_ENV === 'production',
  };
}

function sessionCookieOptions() {
  return {
    httpOnly: true,
    sameSite: 'lax' as const,
    secure: env.NODE_ENV === 'production',
    path: '/',
  };
}

async function createSession(res: Response, userId: string): Promise<void> {
  const rawToken = randomToken();
  const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
  await withUser(userId, (client) =>
    client.query('INSERT INTO sessions (user_id, token_hash, expires_at) VALUES ($1, $2, $3)', [
      userId,
      hashSessionToken(rawToken),
      expiresAt,
    ]),
  );

  const csrfToken = randomToken();
  res.cookie(sessionCookie, rawToken, { ...sessionCookieOptions(), expires: expiresAt });
  res.cookie(csrfCookie, csrfToken, { ...csrfCookieOptions(), expires: expiresAt });
}

const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: env.AUTH_RATE_LIMIT_PER_15_MIN,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
});

router.post('/signup', authLimiter, async (req, res, next) => {
  try {
    const input = authCredentialsSchema.parse(req.body);
    const id = crypto.randomUUID();
    const passwordHash = await argon2.hash(input.password, { type: argon2.argon2id });
    const inserted = await withUser(id, (client) =>
      client.query(
        'INSERT INTO users (id, email, password_hash) VALUES ($1, $2, $3) ON CONFLICT (email) DO NOTHING RETURNING id',
        [id, input.email, passwordHash],
      ),
    );
    if (inserted.rowCount === 0) {
      res
        .status(409)
        .json({ error: { code: 'EMAIL_IN_USE', message: 'An account already uses this email.' } });
      return;
    }

    await createSession(res, id);
    res.status(201).json({ user: { id, email: input.email } });
  } catch (error) {
    next(error);
  }
});

router.post('/login', authLimiter, async (req, res, next) => {
  try {
    const input = authCredentialsSchema.parse(req.body);
    const result = await appPool.query(
      'SELECT user_id, password_hash FROM public.lookup_user_for_login($1)',
      [input.email],
    );
    const user = result.rows[0] as { user_id: string; password_hash: string } | undefined;

    const passwordMatches = await argon2.verify(
      user?.password_hash ?? (await getDummyPasswordHash()),
      input.password,
    );
    if (!user || !passwordMatches) {
      res
        .status(401)
        .json({ error: { code: 'INVALID_CREDENTIALS', message: 'Invalid email or password.' } });
      return;
    }

    await createSession(res, user.user_id);
    res.json({ user: { id: user.user_id, email: input.email } });
  } catch (error) {
    next(error);
  }
});

router.post(
  '/logout',
  requireSession,
  requireCsrf,
  async (req: AuthenticatedRequest, res, next) => {
    try {
      const rawToken = req.cookies?.[sessionCookie] as string;
      await withUser(req.userId!, (client) =>
        client.query('DELETE FROM sessions WHERE user_id = $1 AND token_hash = $2', [
          req.userId,
          hashSessionToken(rawToken),
        ]),
      );
      res.clearCookie(sessionCookie, sessionCookieOptions());
      res.clearCookie(csrfCookie, csrfCookieOptions());
      res.status(204).end();
    } catch (error) {
      next(error);
    }
  },
);

router.get('/me', requireSession, async (req: AuthenticatedRequest, res, next) => {
  try {
    await withUser(req.userId!, async (client) => {
      const result = await client.query('SELECT id, email FROM users WHERE id = $1', [req.userId]);
      const user = result.rows[0] as { id: string; email: string } | undefined;
      if (!user) {
        res.status(404).json({ error: { code: 'USER_NOT_FOUND', message: 'User not found.' } });
        return;
      }
      res.json({ user });
    });
  } catch (error) {
    next(error);
  }
});

router.delete(
  '/account',
  requireSession,
  requireCsrf,
  async (req: AuthenticatedRequest, res, next) => {
    try {
      const storagePaths = await withUser(req.userId!, async (client) => {
        const files = await client.query<{ storage_path: string }>(
          'SELECT storage_path FROM document_versions WHERE user_id = $1',
          [req.userId],
        );
        await client.query('DELETE FROM users WHERE id = $1', [req.userId]);
        return files.rows.map((row) => row.storage_path);
      });
      await Promise.all(storagePaths.map(deleteStoredUpload));
      res.clearCookie(sessionCookie, sessionCookieOptions());
      res.clearCookie(csrfCookie, csrfCookieOptions());
      res.status(204).end();
    } catch (error) {
      next(error);
    }
  },
);

async function assertEmbeddingDimension(providers: ProviderSet): Promise<void> {
  if (providers.embeddings.dimensions !== env.EMBEDDING_DIMENSION) {
    throw new Error(
      `Embedding provider dimension ${providers.embeddings.dimensions} does not match configured ${env.EMBEDDING_DIMENSION}`,
    );
  }
  const result = await appPool.query<{ embedding_type: string | null }>(
    `SELECT format_type(a.atttypid, a.atttypmod) AS embedding_type
     FROM pg_attribute AS a
     WHERE a.attrelid = 'public.chunks'::regclass AND a.attname = 'embedding' AND NOT a.attisdropped`,
  );
  const expectedType = `vector(${env.EMBEDDING_DIMENSION})`;
  if (result.rows[0]?.embedding_type !== expectedType) {
    throw new Error(
      `Database embedding column is ${result.rows[0]?.embedding_type ?? 'missing'}; expected ${expectedType}`,
    );
  }
}

export async function createApp(
  options: {
    providers?: ProviderSet;
    rateLimits?: { uploads?: number; questions?: number };
  } = {},
): Promise<express.Express> {
  await getDummyPasswordHash();
  const providers = options.providers ?? createProviders();
  await assertEmbeddingDimension(providers);
  const app = express();
  app.use(helmet());
  app.use(cors({ origin: env.WEB_ORIGIN, credentials: true }));
  app.use(express.json({ limit: '1mb' }));
  app.use(cookieParser());
  app.use('/auth', router);
  app.use(
    '/documents',
    createDocumentsRouter(
      options.rateLimits?.uploads === undefined ? {} : { uploadLimit: options.rateLimits.uploads },
    ),
  );
  app.use(
    '/conversations',
    createChatRouter(
      providers,
      options.rateLimits?.questions === undefined
        ? {}
        : { questionLimit: options.rateLimits.questions },
    ),
  );

  app.get('/health', (_req, res) => res.json({ ok: true }));

  app.use((error: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (error instanceof z.ZodError) {
      res.status(400).json({
        error: { code: 'VALIDATION_ERROR', message: 'Invalid request.', issues: error.issues },
      });
      return;
    }
    if (error instanceof AppError) {
      res.status(error.status).json({ error: { code: error.code, message: error.message } });
      return;
    }
    if (error instanceof multer.MulterError) {
      const tooLarge = error.code === 'LIMIT_FILE_SIZE';
      res.status(tooLarge ? 413 : 400).json({
        error: {
          code: tooLarge ? 'FILE_TOO_LARGE' : 'UPLOAD_ERROR',
          message: tooLarge
            ? 'The file exceeds the upload size limit.'
            : 'The upload could not be processed.',
        },
      });
      return;
    }
    if (error instanceof ProviderRateLimitError || error instanceof ProviderUnavailableError) {
      res.status(503).json({ error: { code: error.code, message: error.message } });
      return;
    }
    if (error instanceof ProviderConfigurationError) {
      res.status(502).json({ error: { code: error.code, message: error.message } });
      return;
    }
    process.stderr.write(
      `Request failed: ${error instanceof Error ? error.name : 'UnknownError'}\n`,
    );
    res
      .status(500)
      .json({ error: { code: 'INTERNAL_ERROR', message: 'An unexpected error occurred.' } });
  });

  return app;
}
