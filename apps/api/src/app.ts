import crypto from 'node:crypto';
import argon2 from 'argon2';
import cookieParser from 'cookie-parser';
import cors from 'cors';
import express, { type NextFunction, type Request, type Response } from 'express';
import { rateLimit } from 'express-rate-limit';
import helmet from 'helmet';
import { z } from 'zod';
import { authCredentialsSchema } from '@virallens/shared';

import { appPool, withUser } from './db.js';
import { env } from './env.js';

const router = express.Router();

export type AuthenticatedRequest = Request & { userId?: string };

const sessionCookie = 'virallens_session';
const csrfCookie = 'virallens_csrf';
let dummyPasswordHash: Promise<string> | undefined;

function getDummyPasswordHash(): Promise<string> {
  dummyPasswordHash ??= argon2.hash(crypto.randomBytes(32).toString('base64url'), {
    type: argon2.argon2id,
  });
  return dummyPasswordHash;
}

function hashToken(token: string): string {
  return crypto.createHash('sha256').update(token).digest('hex');
}

function randomToken(): string {
  return crypto.randomBytes(32).toString('base64url');
}

function csrfCookieOptions() {
  return {
    httpOnly: false,
    sameSite: 'lax' as const,
    secure: process.env.NODE_ENV === 'production',
  };
}

function sessionCookieOptions() {
  return {
    httpOnly: true,
    sameSite: 'lax' as const,
    secure: process.env.NODE_ENV === 'production',
    path: '/',
  };
}

async function createSession(res: Response, userId: string): Promise<void> {
  const rawToken = randomToken();
  const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
  await withUser(userId, (client) =>
    client.query('INSERT INTO sessions (user_id, token_hash, expires_at) VALUES ($1, $2, $3)', [
      userId,
      hashToken(rawToken),
      expiresAt,
    ]),
  );

  const csrfToken = randomToken();
  res.cookie(sessionCookie, rawToken, { ...sessionCookieOptions(), expires: expiresAt });
  res.cookie(csrfCookie, csrfToken, { ...csrfCookieOptions(), expires: expiresAt });
}

async function requireSession(
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction,
): Promise<void> {
  const rawToken = req.cookies?.[sessionCookie] as string | undefined;
  if (!rawToken) {
    res
      .status(401)
      .json({ error: { code: 'UNAUTHENTICATED', message: 'Authentication required.' } });
    return;
  }

  const session = await appPool.query(
    'SELECT user_id, expires_at FROM public.lookup_session_by_token_hash($1)',
    [hashToken(rawToken)],
  );
  const row = session.rows[0] as { user_id: string; expires_at: Date } | undefined;
  if (!row || row.expires_at.getTime() <= Date.now()) {
    res.clearCookie(sessionCookie);
    res.status(401).json({ error: { code: 'SESSION_EXPIRED', message: 'Your session expired.' } });
    return;
  }

  req.userId = row.user_id;
  next();
}

function requireCsrf(req: Request, res: Response, next: NextFunction): void {
  if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') {
    next();
    return;
  }

  const origin = req.get('origin');
  if (origin && origin !== env.WEB_ORIGIN) {
    res
      .status(403)
      .json({ error: { code: 'CSRF_ORIGIN_REJECTED', message: 'Invalid request origin.' } });
    return;
  }

  const cookieToken = req.cookies?.[csrfCookie] as string | undefined;
  const headerToken = req.get('x-csrf-token');
  if (
    !cookieToken ||
    !headerToken ||
    Buffer.byteLength(cookieToken) !== Buffer.byteLength(headerToken) ||
    !crypto.timingSafeEqual(Buffer.from(cookieToken), Buffer.from(headerToken))
  ) {
    res.status(403).json({ error: { code: 'CSRF_TOKEN_INVALID', message: 'Invalid CSRF token.' } });
    return;
  }
  next();
}

const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 20,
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
          hashToken(rawToken),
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
      await withUser(req.userId!, (client) =>
        client.query('DELETE FROM users WHERE id = $1', [req.userId]),
      );
      res.clearCookie(sessionCookie, sessionCookieOptions());
      res.clearCookie(csrfCookie, csrfCookieOptions());
      res.status(204).end();
    } catch (error) {
      next(error);
    }
  },
);

export async function createApp(): Promise<express.Express> {
  await getDummyPasswordHash();
  const app = express();
  app.use(helmet());
  app.use(cors({ origin: env.WEB_ORIGIN, credentials: true }));
  app.use(express.json({ limit: '1mb' }));
  app.use(cookieParser());
  app.use('/auth', router);

  app.get('/health', (_req, res) => res.json({ ok: true }));

  app.use((error: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (error instanceof z.ZodError) {
      res.status(400).json({
        error: { code: 'VALIDATION_ERROR', message: 'Invalid request.', issues: error.issues },
      });
      return;
    }
    process.stderr.write(
      `Request failed: ${error instanceof Error ? error.message : 'Unknown error'}\n`,
    );
    res
      .status(500)
      .json({ error: { code: 'INTERNAL_ERROR', message: 'An unexpected error occurred.' } });
  });

  return app;
}
