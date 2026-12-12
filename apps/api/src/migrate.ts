import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import pg from 'pg';

const databaseUrl = process.env.DATABASE_URL;
const appUser = process.env.APP_DB_USER;
const appPassword = process.env.APP_DB_PASSWORD;

if (!databaseUrl || !appUser || !appPassword) {
  throw new Error('DATABASE_URL, APP_DB_USER, and APP_DB_PASSWORD are required');
}

const pool = new pg.Pool({ connectionString: databaseUrl });
const appUserName = appUser;
const appPasswordValue = appPassword;

async function main(): Promise<void> {
  await pool.query(
    'CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())',
  );

  const roleExists = await pool.query('SELECT 1 FROM pg_roles WHERE rolname = $1', [appUserName]);
  if (roleExists.rowCount === 0) {
    await pool.query(`CREATE ROLE "${appUserName.replaceAll('"', '""')}" NOLOGIN`);
  }
  await pool.query(
    `ALTER ROLE "${appUserName.replaceAll('"', '""')}" WITH LOGIN PASSWORD '${appPasswordValue.replaceAll("'", "''")}' NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION`,
  );

  const migrationsDirectory = path.resolve(process.cwd(), 'migrations');
  const files = (await readdir(migrationsDirectory)).filter((file) => file.endsWith('.sql')).sort();

  for (const file of files) {
    const applied = await pool.query('SELECT 1 FROM schema_migrations WHERE name = $1', [file]);
    if (applied.rowCount !== 0) continue;

    const sql = await readFile(path.join(migrationsDirectory, file), 'utf8');
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(sql);
      await client.query('INSERT INTO schema_migrations (name) VALUES ($1)', [file]);

      await client.query(`GRANT USAGE ON SCHEMA public TO ${appUserName}`);
      await client.query(
        `GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO ${appUserName}`,
      );
      await client.query(`GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO ${appUserName}`);
      await client.query(
        `GRANT EXECUTE ON FUNCTION public.lookup_user_for_login(text), public.lookup_session_by_token_hash(text) TO ${appUserName}`,
      );
      await client.query(
        `GRANT EXECUTE ON FUNCTION public.claim_ingest_job(text, integer) TO ${appUserName}`,
      );

      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  await pool.end();
  process.stdout.write('Migrations complete.\n');
}

main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
