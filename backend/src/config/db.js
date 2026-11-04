import pg from 'pg';
import { env } from './env.js';
import { logger } from '../core/utils/logger.js';

export const pool = new pg.Pool({
  connectionString: env.DATABASE_URL,
  max: 20,
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 2000,
});

pool.on('error', (err) => {
  logger.error({ err: err.message }, 'Unexpected idle PostgreSQL pool error');
});

export async function query(text, params) {
  return pool.query(text, params);
}

export async function checkHealth(timeoutMs = 2000) {
  let timer;
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error('PostgreSQL health check timed out')), timeoutMs);
  });

  try {
    const checkPromise = (async () => {
      const client = await pool.connect();
      try {
        await client.query('SELECT 1;');
        return true;
      } finally {
        client.release();
      }
    })();

    await Promise.race([checkPromise, timeoutPromise]);
    return true;
  } catch (err) {
    logger.warn({ err: err.message }, 'PostgreSQL health check failed');
    return false;
  } finally {
    clearTimeout(timer);
  }
}
