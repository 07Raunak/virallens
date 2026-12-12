import crypto from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';

import { appPool } from '../db.js';
import { env } from '../env.js';

export type AuthenticatedRequest = Request & { userId?: string };

export const sessionCookie = 'virallens_session';
export const csrfCookie = 'virallens_csrf';

export function hashSessionToken(token: string): string {
  return crypto.createHash('sha256').update(token).digest('hex');
}

export async function requireSession(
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

  const result = await appPool.query(
    'SELECT user_id, expires_at FROM public.lookup_session_by_token_hash($1)',
    [hashSessionToken(rawToken)],
  );
  const row = result.rows[0] as { user_id: string; expires_at: Date } | undefined;
  if (!row || row.expires_at.getTime() <= Date.now()) {
    res.clearCookie(sessionCookie);
    res.status(401).json({ error: { code: 'SESSION_EXPIRED', message: 'Your session expired.' } });
    return;
  }

  req.userId = row.user_id;
  next();
}

export function requireCsrf(req: Request, res: Response, next: NextFunction): void {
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
