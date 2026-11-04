import path from 'path';
import { fileURLToPath } from 'url';
import dotenv from 'dotenv';
import { z } from 'zod';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Load environment variables from cwd .env and workspace root .env
dotenv.config({ path: path.resolve(process.cwd(), '.env') });
dotenv.config({ path: path.resolve(__dirname, '../../../.env') });

export function parseTrustProxy(val) {
  if (val === false || val === 'false') return false;
  if (val === true || val === 'true') return true;
  if (typeof val === 'string' && /^\d+$/.test(val.trim())) {
    return parseInt(val.trim(), 10);
  }
  return val;
}

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
  PORT: z.coerce.number().int().positive().default(3000),
  DATABASE_URL: z.string().min(1, 'DATABASE_URL is required'),
  REDIS_URL: z.string().min(1, 'REDIS_URL is required').default('redis://localhost:6379'),
  JWT_SECRET: z.string().min(32, 'JWT_SECRET must be at least 32 characters'),
  JWT_EXPIRES_IN: z.string().default('24h'),
  COOKIE_SECRET: z.string().min(32, 'COOKIE_SECRET must be at least 32 characters'),
  TRUST_PROXY: z.string().default('false'),
  CORS_ORIGIN: z.string().default('http://localhost:5173'),
  RATE_LIMIT_ENABLED: z.preprocess((val) => {
    if (typeof val === 'string') return val.toLowerCase() === 'true';
    if (typeof val === 'boolean') return val;
    return true;
  }, z.boolean().default(true)),
  MEMBERSHIP_CACHE_TTL_MS: z.coerce.number().int().positive().default(30000),
  MEMBERSHIP_CACHE_MAX_ENTRIES: z.coerce.number().int().positive().default(10000),
  PRESENCE_HEARTBEAT_INTERVAL_MS: z.coerce.number().int().positive().default(25000),
  PRESENCE_LEASE_TTL_SECONDS: z.coerce.number().int().positive().default(75),
  PRESENCE_SWEEP_INTERVAL_MS: z.coerce.number().int().positive().default(15000),
  // Approved Relay V1 Argon2id parameters
  ARGON2_MEMORY_KB: z.coerce.number().int().positive().default(19456),
  ARGON2_TIME_COST: z.coerce.number().int().positive().default(2),
  ARGON2_PARALLELISM: z.coerce.number().int().positive().default(1),
});

const parsed = envSchema.safeParse(process.env);

if (!parsed.success) {
  console.error('[env] Invalid environment configuration:');
  console.error(JSON.stringify(parsed.error.format(), null, 2));
  process.exit(1);
}

export const env = {
  ...parsed.data,
  parsedTrustProxy: parseTrustProxy(parsed.data.TRUST_PROXY),
};
