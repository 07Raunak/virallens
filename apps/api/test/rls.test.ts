import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { Express } from 'express';
import pg, { type PoolClient } from 'pg';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const adminUrl =
  process.env.DATABASE_URL ?? 'postgresql://virallens_admin:change-me@127.0.0.1:5432/virallens';
const appUser = process.env.APP_DB_USER ?? 'virallens_app';
const appPassword = process.env.APP_DB_PASSWORD ?? 'change-me-too';
const appUrl =
  process.env.APP_DATABASE_URL ?? `postgresql://${appUser}:${appPassword}@127.0.0.1:5432/virallens`;
process.env.APP_DATABASE_URL ??= appUrl;
process.env.WEB_ORIGIN ??= 'http://localhost:3000';
process.env.SESSION_SECRET ??= 'test-only-session-secret-long-enough-123456';
const tenantTables = [
  'users',
  'sessions',
  'documents',
  'document_versions',
  'chunks',
  'conversations',
  'messages',
  'jobs',
];
const ownedTables = tenantTables.filter((tableName) => tableName !== 'users');

const admin = new pg.Pool({ connectionString: adminUrl });
const app = new pg.Pool({ connectionString: appUrl });
const fixtureUserIds: string[] = [];
let runtimePool: pg.Pool | undefined;
let testApi: Express;

beforeAll(async () => {
  await admin.query('CREATE EXTENSION IF NOT EXISTS vector');
  await admin.query('CREATE EXTENSION IF NOT EXISTS pgcrypto');

  const role = await admin.query('SELECT 1 FROM pg_roles WHERE rolname = $1', [appUser]);
  if (role.rowCount === 0) {
    await admin.query(`CREATE ROLE "${appUser.replaceAll('"', '""')}" NOLOGIN`);
  }
  await admin.query(
    `ALTER ROLE "${appUser.replaceAll('"', '""')}" WITH LOGIN PASSWORD '${appPassword.replaceAll("'", "''")}' NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION`,
  );

  const migrationsDirectory = path.resolve(process.cwd(), 'migrations');
  const migrationFiles = (await fs.readdir(migrationsDirectory))
    .filter((file) => file.endsWith('.sql'))
    .sort();
  for (const file of migrationFiles) {
    const migration = await fs.readFile(path.join(migrationsDirectory, file), 'utf8');
    await admin.query(migration);
  }
  await admin.query(`GRANT USAGE ON SCHEMA public TO "${appUser.replaceAll('"', '""')}"`);
  await admin.query(
    `GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO "${appUser.replaceAll('"', '""')}"`,
  );
  await admin.query(
    `GRANT EXECUTE ON FUNCTION public.lookup_user_for_login(text), public.lookup_session_by_token_hash(text) TO "${appUser.replaceAll('"', '""')}"`,
  );

  const [{ createApp }, { appPool }] = await Promise.all([
    import('../src/app.js'),
    import('../src/db.js'),
  ]);
  testApi = await createApp();
  runtimePool = appPool;
});

afterAll(async () => {
  if (fixtureUserIds.length > 0) {
    await admin.query('DELETE FROM users WHERE id = ANY($1::uuid[])', [fixtureUserIds]);
  }
  await runtimePool?.end();
  await app.end();
  await admin.end();
});

async function withTenant<T>(userId: string, work: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await app.connect();
  try {
    await client.query('BEGIN');
    await client.query("SELECT set_config('app.user_id', $1, true)", [userId]);
    const result = await work(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

type CookieResponse = {
  headers: { 'set-cookie'?: string | string[] };
};

type AuthCookies = {
  sessionCookie: string;
  csrfCookie: string;
  csrfToken: string;
};

function parseAuthCookies(response: CookieResponse): AuthCookies {
  const setCookieHeader = response.headers['set-cookie'];
  const cookieHeaders = Array.isArray(setCookieHeader)
    ? setCookieHeader
    : setCookieHeader
      ? [setCookieHeader]
      : [];
  const sessionCookie = cookieHeaders.find((value) => value.startsWith('virallens_session='));
  const csrfCookie = cookieHeaders.find((value) => value.startsWith('virallens_csrf='));
  if (!sessionCookie || !csrfCookie) {
    throw new Error('Expected both auth cookies');
  }

  const session = sessionCookie.split(';', 1)[0]!;
  const csrf = csrfCookie.split(';', 1)[0]!;
  return {
    sessionCookie: session,
    csrfCookie: csrf,
    csrfToken: csrf.slice('virallens_csrf='.length),
  };
}

function cookieHeader(cookies: AuthCookies): string {
  return `${cookies.sessionCookie}; ${cookies.csrfCookie}`;
}

async function signUp(email: string, password: string) {
  const response = await request(testApi).post('/auth/signup').send({ email, password });
  if (response.status === 201) {
    fixtureUserIds.push(response.body.user.id as string);
  }
  return response;
}

async function seedPrivateDocument(userId: string): Promise<string> {
  const documentId = crypto.randomUUID();
  await withTenant(userId, (client) =>
    client.query('INSERT INTO documents (id, user_id, name) VALUES ($1, $2, $3)', [
      documentId,
      userId,
      'private-to-a',
    ]),
  );
  return documentId;
}

async function seedAllTenantRows(userId: string): Promise<void> {
  const documentId = crypto.randomUUID();
  const versionId = crypto.randomUUID();
  const conversationId = crypto.randomUUID();

  await withTenant(userId, async (client) => {
    await client.query('INSERT INTO documents (id, user_id, name) VALUES ($1, $2, $3)', [
      documentId,
      userId,
      'delete-account-document',
    ]);
    await client.query(
      `INSERT INTO document_versions
        (id, user_id, document_id, version_number, content_hash, status, storage_path)
       VALUES ($1, $2, $3, 1, $4, 'ready', $5)`,
      [versionId, userId, documentId, crypto.randomUUID(), 'test/private.pdf'],
    );
    await client.query(
      'UPDATE documents SET current_version_id = $1 WHERE id = $2 AND user_id = $3',
      [versionId, documentId, userId],
    );
    await client.query(
      `INSERT INTO chunks
        (user_id, document_version_id, page_start, page_end, chunk_type, content, position)
       VALUES ($1, $2, 1, 1, 'text', 'private content', 1)`,
      [userId, versionId],
    );
    await client.query('INSERT INTO conversations (id, user_id, title) VALUES ($1, $2, $3)', [
      conversationId,
      userId,
      'private conversation',
    ]);
    await client.query(
      `INSERT INTO messages (user_id, conversation_id, role, content)
       VALUES ($1, $2, 'user', 'private message')`,
      [userId, conversationId],
    );
    await client.query(
      `INSERT INTO jobs (user_id, document_version_id, job_type, status)
       VALUES ($1, $2, 'test', 'queued')`,
      [userId, versionId],
    );
  });
}

describe('tenant Row Level Security', () => {
  it('connects as a non-owner app role with RLS enabled and forced on every tenant table', async () => {
    const role = await app.query(
      `SELECT current_user AS role_name, r.rolsuper, r.rolbypassrls,
        EXISTS (
          SELECT 1 FROM pg_class c
          JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = 'public' AND c.relkind = 'r'
            AND c.relname = ANY($1::text[]) AND c.relowner = r.oid
        ) AS owns_tenant_table
       FROM pg_roles r WHERE r.rolname = current_user`,
      [tenantTables],
    );
    expect(role.rowCount).toBe(1);
    expect(role.rows[0]).toEqual({
      role_name: appUser,
      rolsuper: false,
      rolbypassrls: false,
      owns_tenant_table: false,
    });

    const tables = await admin.query(
      `SELECT c.relname AS table_name, c.relrowsecurity, c.relforcerowsecurity,
          p.policyname, p.cmd, p.qual, p.with_check
       FROM pg_class c
       JOIN pg_namespace n ON n.oid = c.relnamespace
       LEFT JOIN pg_policies p ON p.schemaname = n.nspname AND p.tablename = c.relname
       WHERE n.nspname = 'public' AND c.relkind = 'r'
         AND c.relname = ANY($1::text[])
       ORDER BY c.relname, p.policyname`,
      [tenantTables],
    );
    expect([...new Set(tables.rows.map((row) => row.table_name))].sort()).toEqual(
      [...tenantTables].sort(),
    );
    for (const tableName of tenantTables) {
      const policies = tables.rows.filter((row) => row.table_name === tableName);
      expect(policies).toHaveLength(1);
      expect(policies[0].relrowsecurity).toBe(true);
      expect(policies[0].relforcerowsecurity).toBe(true);
      expect(policies[0].cmd).toBe('ALL');
      expect(policies[0].qual).toContain("current_setting('app.user_id'::text, true)");
      expect(policies[0].qual).toContain('::uuid');
      expect(policies[0].with_check).toContain("current_setting('app.user_id'::text, true)");
      expect(policies[0].with_check).toContain('::uuid');
    }

    const userIdColumns = await admin.query(
      `SELECT table_name, is_nullable FROM information_schema.columns
       WHERE table_schema = 'public' AND table_name = ANY($1::text[])
         AND column_name = 'user_id'`,
      [ownedTables],
    );
    expect(userIdColumns.rows).toHaveLength(ownedTables.length);
    expect(userIdColumns.rows.every((row) => row.is_nullable === 'NO')).toBe(true);

    const usersId = await admin.query(
      `SELECT is_nullable FROM information_schema.columns
       WHERE table_schema = 'public' AND table_name = 'users' AND column_name = 'id'`,
    );
    expect(usersId.rows).toEqual([{ is_nullable: 'NO' }]);
  });

  it('limits the BYPASSRLS lookup owner to the two auth functions and tables', async () => {
    const lookupRole = await admin.query(
      `SELECT r.rolsuper, r.rolbypassrls, r.rolcanlogin,
          pg_has_role($1, r.oid, 'MEMBER') AS app_is_member,
          ARRAY(
            SELECT p.proname::text FROM pg_proc p WHERE p.proowner = r.oid ORDER BY p.proname
          )::text[] AS owned_functions,
          EXISTS (
            SELECT 1 FROM pg_class c
            WHERE c.relowner = r.oid AND c.relkind IN ('r', 'p', 'v', 'm', 'S')
          ) AS owns_relation,
          has_table_privilege(r.rolname, 'public.users', 'SELECT') AS can_read_users,
          has_table_privilege(r.rolname, 'public.sessions', 'SELECT') AS can_read_sessions,
          has_table_privilege(r.rolname, 'public.documents', 'SELECT') AS can_read_documents,
          has_table_privilege(r.rolname, 'public.users', 'INSERT') AS can_insert_users,
          has_table_privilege(r.rolname, 'public.sessions', 'UPDATE') AS can_update_sessions
       FROM pg_roles r WHERE r.rolname = 'virallens_auth_lookup'`,
      [appUser],
    );
    expect(lookupRole.rows).toEqual([
      {
        rolsuper: false,
        rolbypassrls: true,
        rolcanlogin: false,
        app_is_member: false,
        owned_functions: ['lookup_session_by_token_hash', 'lookup_user_for_login'],
        owns_relation: false,
        can_read_users: true,
        can_read_sessions: true,
        can_read_documents: false,
        can_insert_users: false,
        can_update_sessions: false,
      },
    ]);

    const lookupFunctions = await admin.query(
      `SELECT proname, prosrc FROM pg_proc
       WHERE proname IN ('lookup_user_for_login', 'lookup_session_by_token_hash')`,
    );
    expect(lookupFunctions.rows).toHaveLength(2);
    expect(lookupFunctions.rows.every((row) => !row.prosrc.includes('app.user_id'))).toBe(true);
  });

  it('fails closed when app.user_id has never been set on the connection', async () => {
    const client = new pg.Client({ connectionString: appUrl });
    await client.connect();
    try {
      const setting = await client.query("SELECT current_setting('app.user_id', true) AS user_id");
      expect(setting.rows[0].user_id).toBeNull();
      expect((await client.query('SELECT id FROM documents')).rows).toEqual([]);
      expect((await client.query('SELECT id FROM users')).rows).toEqual([]);
    } finally {
      await client.end();
    }
  });

  it('blocks cross-user SELECT, UPDATE, DELETE, and INSERT without user_id filters', async () => {
    const userA = crypto.randomUUID();
    const userB = crypto.randomUUID();
    const documentId = crypto.randomUUID();
    fixtureUserIds.push(userA, userB);

    await admin.query(
      'INSERT INTO users (id, email, password_hash) VALUES ($1, $2, $3), ($4, $5, $6)',
      [userA, `${userA}@example.test`, 'hash-a', userB, `${userB}@example.test`, 'hash-b'],
    );
    await admin.query('INSERT INTO documents (id, user_id, name) VALUES ($1, $2, $3)', [
      documentId,
      userA,
      'private-a',
    ]);

    await withTenant(userB, async (client) => {
      expect((await client.query('SELECT id, user_id, name FROM documents')).rows).toEqual([]);
      expect(
        (await client.query("UPDATE documents SET name = 'changed' RETURNING id")).rows,
      ).toEqual([]);
      expect((await client.query('DELETE FROM documents RETURNING id')).rows).toEqual([]);
      await expect(
        client.query('INSERT INTO documents (id, user_id, name) VALUES ($1, $2, $3)', [
          crypto.randomUUID(),
          userA,
          'forbidden',
        ]),
      ).rejects.toMatchObject({ code: '42501' });
    });

    const unchanged = await admin.query('SELECT name FROM documents WHERE id = $1', [documentId]);
    expect(unchanged.rows).toEqual([{ name: 'private-a' }]);
  });

  it('limits pre-auth lookup functions to exact matching credentials and session hashes', async () => {
    const userA = crypto.randomUUID();
    const userB = crypto.randomUUID();
    fixtureUserIds.push(userA, userB);
    const rawTokenA = crypto.randomBytes(32).toString('base64url');
    const rawTokenB = crypto.randomBytes(32).toString('base64url');
    const tokenHashA = crypto.createHash('sha256').update(rawTokenA).digest('hex');
    const tokenHashB = crypto.createHash('sha256').update(rawTokenB).digest('hex');
    const expiresAt = new Date(Date.now() + 60_000);

    await admin.query(
      'INSERT INTO users (id, email, password_hash) VALUES ($1, $2, $3), ($4, $5, $6)',
      [userA, `${userA}@example.test`, 'hash-a', userB, `${userB}@example.test`, 'hash-b'],
    );
    await admin.query(
      'INSERT INTO sessions (user_id, token_hash, expires_at) VALUES ($1, $2, $3), ($4, $5, $3)',
      [userA, tokenHashA, expiresAt, userB, tokenHashB],
    );

    const login = await app.query('SELECT * FROM public.lookup_user_for_login($1)', [
      `${userA}@example.test`,
    ]);
    expect(login.rows).toEqual([{ user_id: userA, password_hash: 'hash-a' }]);
    expect(
      (await app.query('SELECT * FROM public.lookup_user_for_login($1)', ['missing@example.test']))
        .rows,
    ).toEqual([]);

    const session = await app.query('SELECT * FROM public.lookup_session_by_token_hash($1)', [
      tokenHashA,
    ]);
    expect(session.rows).toEqual([{ user_id: userA, expires_at: expect.any(Date) }]);
    expect(
      (
        await app.query('SELECT * FROM public.lookup_session_by_token_hash($1)', [
          crypto.createHash('sha256').update('unknown-token').digest('hex'),
        ])
      ).rows,
    ).toEqual([]);
    expect(session.rows).toHaveLength(1);
    expect(session.rows[0]).not.toHaveProperty('token_hash');
    expect(tokenHashB).not.toBe(rawTokenB);
  });

  it('does not expose sessions to the app role outside the exact-match lookup', async () => {
    const result = await app.query('SELECT user_id, token_hash FROM sessions');
    expect(result.rows).toEqual([]);
  });

  it('stores only a SHA-256 hash of the raw session cookie', async () => {
    const email = `${crypto.randomUUID()}@example.test`;
    const password = 'valid-test-password-123';
    const response = await signUp(email, password);
    expect(response.status).toBe(201);

    const cookies = parseAuthCookies(response);
    const rawToken = decodeURIComponent(cookies.sessionCookie.split('=', 2)[1]!);
    const sessions = await admin.query('SELECT token_hash FROM sessions WHERE user_id = $1', [
      response.body.user.id,
    ]);
    expect(sessions.rows).toEqual([
      { token_hash: crypto.createHash('sha256').update(rawToken).digest('hex') },
    ]);
    expect(sessions.rows[0].token_hash).not.toBe(rawToken);

    const login = await request(testApi).post('/auth/login').send({ email, password });
    expect(login.status).toBe(200);
    expect(login.body.user.id).toBe(response.body.user.id);
  });

  it('supports signup, duplicate rejection, login, and the authenticated /me route for two users', async () => {
    const emailA = `${crypto.randomUUID()}@example.test`;
    const emailB = `${crypto.randomUUID()}@example.test`;
    const passwordA = 'account-a-password-123';
    const passwordB = 'account-b-password-456';
    const signupA = await signUp(emailA, passwordA);
    expect(signupA.status).toBe(201);
    const userA = signupA.body.user.id as string;

    const duplicate = await signUp(emailA, passwordA);
    expect(duplicate.status).toBe(409);

    const signupB = await signUp(emailB, passwordB);
    expect(signupB.status).toBe(201);
    const userB = signupB.body.user.id as string;

    const wrongPassword = await request(testApi)
      .post('/auth/login')
      .send({ email: emailA, password: 'wrong-password-123' });
    expect(wrongPassword.status).toBe(401);

    const unknownEmail = await request(testApi)
      .post('/auth/login')
      .send({ email: 'unknown@example.test', password: passwordA });
    expect(unknownEmail.status).toBe(401);

    const loginA = await request(testApi)
      .post('/auth/login')
      .send({ email: emailA, password: passwordA });
    const loginB = await request(testApi)
      .post('/auth/login')
      .send({ email: emailB, password: passwordB });
    expect(loginA.status).toBe(200);
    expect(loginB.status).toBe(200);

    const meA = await request(testApi)
      .get('/auth/me')
      .set('Cookie', cookieHeader(parseAuthCookies(loginA)));
    const meB = await request(testApi)
      .get('/auth/me')
      .set('Cookie', cookieHeader(parseAuthCookies(loginB)));
    expect(meA.body.user).toEqual({ id: userA, email: emailA });
    expect(meB.body.user).toEqual({ id: userB, email: emailB });
  });

  it('rejects invalid and expired sessions and rejects CSRF on logout and account deletion', async () => {
    const email = `${crypto.randomUUID()}@example.test`;
    const password = 'csrf-session-password-123';
    const signup = await signUp(email, password);
    expect(signup.status).toBe(201);
    const userId = signup.body.user.id as string;
    const cookies = parseAuthCookies(signup);

    expect((await request(testApi).get('/auth/me')).status).toBe(401);
    const invalidSession = await request(testApi)
      .get('/auth/me')
      .set('Cookie', `virallens_session=${crypto.randomBytes(32).toString('base64url')}`);
    expect(invalidSession.status).toBe(401);

    const expiredToken = crypto.randomBytes(32).toString('base64url');
    await admin.query(
      'INSERT INTO sessions (user_id, token_hash, expires_at) VALUES ($1, $2, $3)',
      [
        userId,
        crypto.createHash('sha256').update(expiredToken).digest('hex'),
        new Date(Date.now() - 60_000),
      ],
    );
    const expiredSession = await request(testApi)
      .get('/auth/me')
      .set('Cookie', `virallens_session=${expiredToken}`);
    expect(expiredSession.status).toBe(401);
    expect(expiredSession.body.error.code).toBe('SESSION_EXPIRED');

    const logoutWithoutCsrf = await request(testApi)
      .post('/auth/logout')
      .set('Cookie', cookieHeader(cookies));
    expect(logoutWithoutCsrf.status).toBe(403);

    const logoutWithWrongLengthToken = await request(testApi)
      .post('/auth/logout')
      .set('Cookie', cookieHeader(cookies))
      .set('x-csrf-token', 'x');
    expect(logoutWithWrongLengthToken.status).toBe(403);

    const logoutFromWrongOrigin = await request(testApi)
      .post('/auth/logout')
      .set('Cookie', cookieHeader(cookies))
      .set('x-csrf-token', cookies.csrfToken)
      .set('Origin', 'https://untrusted.example');
    expect(logoutFromWrongOrigin.status).toBe(403);

    const deleteWithoutCsrf = await request(testApi)
      .delete('/auth/account')
      .set('Cookie', cookieHeader(cookies));
    expect(deleteWithoutCsrf.status).toBe(403);

    const logout = await request(testApi)
      .post('/auth/logout')
      .set('Cookie', cookieHeader(cookies))
      .set('x-csrf-token', cookies.csrfToken)
      .set('Origin', 'http://localhost:3000');
    expect(logout.status).toBe(204);
    expect(
      (await request(testApi).get('/auth/me').set('Cookie', cookies.sessionCookie)).status,
    ).toBe(401);
  });

  it('keeps user B from reading user A data after B logs in', async () => {
    const emailA = `${crypto.randomUUID()}@example.test`;
    const emailB = `${crypto.randomUUID()}@example.test`;
    const passwordA = 'private-user-a-password';
    const passwordB = 'private-user-b-password';
    const signupA = await signUp(emailA, passwordA);
    const signupB = await signUp(emailB, passwordB);
    const userA = signupA.body.user.id as string;
    const userB = signupB.body.user.id as string;
    const documentA = await seedPrivateDocument(userA);

    const loginB = await request(testApi)
      .post('/auth/login')
      .send({ email: emailB, password: passwordB });
    expect(loginB.status).toBe(200);
    const meB = await request(testApi)
      .get('/auth/me')
      .set('Cookie', cookieHeader(parseAuthCookies(loginB)));
    expect(meB.body.user).toEqual({ id: userB, email: emailB });

    const visibleDocuments = await withTenant(userB, (client) =>
      client.query('SELECT id, name FROM documents'),
    );
    expect(visibleDocuments.rows).toEqual([]);
    expect(
      (
        await admin.query('SELECT id FROM documents WHERE id = $1 AND user_id = $2', [
          documentA,
          userA,
        ])
      ).rows,
    ).toEqual([{ id: documentA }]);
  });

  it('deletes an account and cascades its rows from every tenant table', async () => {
    const emailA = `${crypto.randomUUID()}@example.test`;
    const emailB = `${crypto.randomUUID()}@example.test`;
    const signupA = await signUp(emailA, 'delete-user-a-password');
    const signupB = await signUp(emailB, 'delete-user-b-password');
    const userA = signupA.body.user.id as string;
    const userB = signupB.body.user.id as string;
    const cookiesA = parseAuthCookies(signupA);
    await seedAllTenantRows(userA);

    const rejectedDelete = await request(testApi)
      .delete('/auth/account')
      .set('Cookie', cookieHeader(cookiesA));
    expect(rejectedDelete.status).toBe(403);

    const deleted = await request(testApi)
      .delete('/auth/account')
      .set('Cookie', cookieHeader(cookiesA))
      .set('x-csrf-token', cookiesA.csrfToken)
      .set('Origin', 'http://localhost:3000');
    expect(deleted.status).toBe(204);

    const counts = await Promise.all([
      admin.query('SELECT count(*)::int AS count FROM users WHERE id = $1', [userA]),
      admin.query('SELECT count(*)::int AS count FROM sessions WHERE user_id = $1', [userA]),
      admin.query('SELECT count(*)::int AS count FROM documents WHERE user_id = $1', [userA]),
      admin.query('SELECT count(*)::int AS count FROM document_versions WHERE user_id = $1', [
        userA,
      ]),
      admin.query('SELECT count(*)::int AS count FROM chunks WHERE user_id = $1', [userA]),
      admin.query('SELECT count(*)::int AS count FROM conversations WHERE user_id = $1', [userA]),
      admin.query('SELECT count(*)::int AS count FROM messages WHERE user_id = $1', [userA]),
      admin.query('SELECT count(*)::int AS count FROM jobs WHERE user_id = $1', [userA]),
    ]);
    expect(counts.map((result) => result.rows[0].count)).toEqual(Array(8).fill(0));
    expect((await admin.query('SELECT id FROM users WHERE id = $1', [userB])).rows).toEqual([
      { id: userB },
    ]);
    expect(
      (await request(testApi).get('/auth/me').set('Cookie', cookiesA.sessionCookie)).status,
    ).toBe(401);
  });
});
