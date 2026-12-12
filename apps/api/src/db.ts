import pg from 'pg';

import { env } from './env.js';

export const adminPool = new pg.Pool({ connectionString: env.DATABASE_URL });
export const appPool = new pg.Pool({ connectionString: env.APP_DATABASE_URL });

export async function withUser<T>(
  userId: string,
  work: (client: pg.PoolClient) => Promise<T>,
): Promise<T> {
  const client = await appPool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT set_config($1, $2, true)', ['app.user_id', userId]);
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
