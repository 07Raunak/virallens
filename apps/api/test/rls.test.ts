import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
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
let runtimePool: pg.Pool | undefined;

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

  const migration = await fs.readFile(
    path.resolve(process.cwd(), 'migrations/001_initial.sql'),
    'utf8',
  );
  await admin.query(migration);
  await admin.query(`GRANT USAGE ON SCHEMA public TO "${appUser.replaceAll('"', '""')}"`);
  await admin.query(
    `GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO "${appUser.replaceAll('"', '""')}"`,
  );
  await admin.query(
    `GRANT EXECUTE ON FUNCTION public.lookup_user_for_login(text), public.lookup_session_by_token_hash(text) TO "${appUser.replaceAll('"', '""')}"`,
  );
});

afterAll(async () => {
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
    const [{ createApp }, { appPool }] = await Promise.all([
      import('../src/app.js'),
      import('../src/db.js'),
    ]);
    runtimePool = appPool;
    const email = `${crypto.randomUUID()}@example.test`;
    const password = 'valid-test-password-123';
    const response = await request(createApp()).post('/auth/signup').send({ email, password });
    expect(response.status).toBe(201);

    const setCookieHeader = response.headers['set-cookie'];
    const cookieHeaders = Array.isArray(setCookieHeader)
      ? setCookieHeader
      : setCookieHeader
        ? [setCookieHeader]
        : [];
    const cookie = cookieHeaders.find((value) => value.startsWith('virallens_session='));
    expect(cookie).toBeDefined();
    const rawToken = decodeURIComponent(cookie!.split(';', 1)[0]!.split('=', 2)[1]!);
    const sessions = await admin.query('SELECT token_hash FROM sessions WHERE user_id = $1', [
      response.body.user.id,
    ]);
    expect(sessions.rows).toEqual([
      { token_hash: crypto.createHash('sha256').update(rawToken).digest('hex') },
    ]);
    expect(sessions.rows[0].token_hash).not.toBe(rawToken);

    const login = await request(createApp()).post('/auth/login').send({ email, password });
    expect(login.status).toBe(200);
    expect(login.body.user.id).toBe(response.body.user.id);
  });
});
