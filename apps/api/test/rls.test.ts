import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const adminUrl =
  process.env.DATABASE_URL ?? 'postgresql://virallens_admin:change-me@127.0.0.1:5432/virallens';
const appUser = process.env.APP_DB_USER ?? 'virallens_app';
const appPassword = process.env.APP_DB_PASSWORD ?? 'change-me-too';
const appUrl =
  process.env.APP_DATABASE_URL ?? `postgresql://${appUser}:${appPassword}@127.0.0.1:5432/virallens`;

const admin = new pg.Pool({ connectionString: adminUrl });
const app = new pg.Pool({ connectionString: appUrl });

beforeAll(async () => {
  await admin.query('CREATE EXTENSION IF NOT EXISTS vector');
  await admin.query('CREATE EXTENSION IF NOT EXISTS pgcrypto');

  const role = await admin.query('SELECT 1 FROM pg_roles WHERE rolname = $1', [appUser]);
  if (role.rowCount === 0) {
    await admin.query(`CREATE ROLE "${appUser.replaceAll('"', '""')}" NOLOGIN`);
  }
  await admin.query(`ALTER ROLE "${appUser.replaceAll('"', '""')}" WITH LOGIN PASSWORD $1`, [
    appPassword,
  ]);

  const migration = await fs.readFile(
    path.resolve(process.cwd(), 'migrations/001_initial.sql'),
    'utf8',
  );
  await admin.query(migration);
  await admin.query(`GRANT USAGE ON SCHEMA public TO "${appUser.replaceAll('"', '""')}"`);
  await admin.query(
    `GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO "${appUser.replaceAll('"', '""')}"`,
  );
});

afterAll(async () => {
  await app.end();
  await admin.end();
});

describe('tenant Row Level Security', () => {
  it('blocks a direct cross-user document query even without an application WHERE filter', async () => {
    const userA = crypto.randomUUID();
    const userB = crypto.randomUUID();

    await admin.query(
      'INSERT INTO users (id, email, password_hash) VALUES ($1, $2, $3), ($4, $5, $6)',
      [userA, `${userA}@example.test`, 'hash-a', userB, `${userB}@example.test`, 'hash-b'],
    );

    await app.query('SELECT set_config($1, $2, false)', ['app.user_id', userA]);
    await app.query('INSERT INTO documents (id, user_id, name) VALUES ($1, $2, $3)', [
      crypto.randomUUID(),
      userA,
      'private-a',
    ]);

    await app.query('SELECT set_config($1, $2, false)', ['app.user_id', userB]);
    const result = await app.query('SELECT id, user_id, name FROM documents');

    expect(result.rows).toEqual([]);
  });

  it('blocks an application role from inserting a row into another tenant', async () => {
    const userA = crypto.randomUUID();
    const userB = crypto.randomUUID();
    await admin.query(
      'INSERT INTO users (id, email, password_hash) VALUES ($1, $2, $3), ($4, $5, $6)',
      [userA, `${userA}@example.test`, 'hash-a', userB, `${userB}@example.test`, 'hash-b'],
    );

    await app.query('SELECT set_config($1, $2, false)', ['app.user_id', userA]);
    await expect(
      app.query('INSERT INTO documents (id, user_id, name) VALUES ($1, $2, $3)', [
        crypto.randomUUID(),
        userB,
        'forbidden',
      ]),
    ).rejects.toMatchObject({ code: '42501' });
  });
});
