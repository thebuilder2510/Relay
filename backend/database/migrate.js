import fs from 'fs/promises';
import path from 'path';
import { fileURLToPath } from 'url';
import pg from 'pg';
import dotenv from 'dotenv';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Load environment variables from backend/.env or root .env
dotenv.config({ path: path.resolve(process.cwd(), '.env') });
dotenv.config({ path: path.resolve(__dirname, '../../.env') });

const ADVISORY_LOCK_ID = 847291847;

export async function runMigrations(customMigrationsDir = null) {
  const migrationsDir = customMigrationsDir
    ? path.resolve(customMigrationsDir)
    : path.resolve(__dirname, 'migrations');

  const connectionConfig = process.env.DATABASE_URL
    ? { connectionString: process.env.DATABASE_URL }
    : {
        host: process.env.POSTGRES_HOST || 'localhost',
        port: parseInt(process.env.POSTGRES_PORT || '5432', 10),
        user: process.env.POSTGRES_USER || 'postgres',
        password: process.env.POSTGRES_PASSWORD || 'postgres',
        database: process.env.POSTGRES_DB || 'relay',
      };

  const client = new pg.Client(connectionConfig);

  let lockAcquired = false;

  try {
    await client.connect();
    console.log('[migrate] Connected to PostgreSQL.');

    // Acquire session-level advisory lock
    console.log(`[migrate] Acquiring advisory lock ${ADVISORY_LOCK_ID}...`);
    await client.query('SELECT pg_advisory_lock($1);', [ADVISORY_LOCK_ID]);
    lockAcquired = true;
    console.log('[migrate] Advisory lock acquired.');

    // Ensure schema_migrations table exists
    await client.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        id SERIAL PRIMARY KEY,
        name TEXT NOT NULL UNIQUE,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );
    `);

    // Discover migration files
    let dirEntries = [];
    try {
      dirEntries = await fs.readdir(migrationsDir);
    } catch (err) {
      if (err.code === 'ENOENT') {
        dirEntries = [];
      } else {
        throw err;
      }
    }

    const migrationFiles = dirEntries
      .filter((file) => file.endsWith('.sql'))
      .sort();

    // Query already applied migrations
    const { rows: appliedRows } = await client.query(
      'SELECT name FROM schema_migrations;'
    );
    const appliedSet = new Set(appliedRows.map((r) => r.name));

    const pending = migrationFiles.filter((file) => !appliedSet.has(file));

    if (pending.length === 0) {
      console.log('[migrate] 0 pending migrations. Database is up to date.');
      return;
    }

    console.log(`[migrate] Found ${pending.length} pending migration(s). Applying in order...`);

    for (const file of pending) {
      const filePath = path.join(migrationsDir, file);
      const sql = await fs.readFile(filePath, 'utf8');

      console.log(`[migrate] Applying: ${file}...`);

      try {
        await client.query('BEGIN;');
        await client.query(sql);
        await client.query(
          'INSERT INTO schema_migrations (name) VALUES ($1);',
          [file]
        );
        await client.query('COMMIT;');
        console.log(`[migrate] Successfully applied: ${file}`);
      } catch (migrationErr) {
        await client.query('ROLLBACK;');
        throw new Error(
          `Migration failed in file "${file}": ${migrationErr.message}`
        );
      }
    }

    console.log('[migrate] All pending migrations successfully applied.');
  } finally {
    if (lockAcquired) {
      try {
        await client.query('SELECT pg_advisory_unlock($1);', [ADVISORY_LOCK_ID]);
        console.log('[migrate] Advisory lock released.');
      } catch (unlockErr) {
        console.error('[migrate] Warning: Failed to release advisory lock:', unlockErr.message);
      }
    }
    await client.end().catch(() => {});
  }
}

// Execute directly if run as main script
const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename);
if (isMain) {
  const targetDir = process.argv[2] || process.env.MIGRATIONS_DIR || null;
  runMigrations(targetDir)
    .then(() => {
      process.exit(0);
    })
    .catch((err) => {
      console.error('[migrate] ERROR:', err.message);
      process.exit(1);
    });
}
