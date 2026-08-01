import pg from 'pg';
import { env, envInt } from './config.js';

export function createPool(database) {
  const pool = new pg.Pool({
    host: env('POSTGRES_HOST', 'postgres'),
    port: envInt('POSTGRES_PORT', 5432),
    user: env('POSTGRES_USER', 'voltgo'),
    password: env('POSTGRES_PASSWORD', 'voltgo_pwd'),
    database,
    max: envInt('PG_POOL_MAX', 10),
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: 5000,
    application_name: database
  });
  pool.on('error', (e) => console.error({ msg: 'pg_pool_error', err: e.message }));
  return pool;
}

/** Transaction helper: mọi thay đổi state + ghi outbox phải nằm trong 1 transaction. */
export async function withTransaction(pool, fn) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const out = await fn(client);
    await client.query('COMMIT');
    return out;
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}

export async function waitForDb(pool, logger, retries = 30) {
  for (let i = 0; i < retries; i++) {
    try { await pool.query('SELECT 1'); return; }
    catch (e) { logger.warn({ attempt: i + 1, err: e.message }, 'waiting_for_db'); await new Promise((r) => setTimeout(r, 2000)); }
  }
  throw new Error('Database not reachable');
}
