import pino from 'pino';
import { env } from '../../config/env.js';

export const logger = pino({
  level: env.NODE_ENV === 'test' ? 'silent' : 'info',
  redact: {
    paths: [
      'req.headers.authorization',
      'req.headers.cookie',
      'res.headers["set-cookie"]',
      '*.password',
      '*.password_hash',
      '*.token',
      '*.jwt',
      '*.secret',
      '*.apiKey',
      '*.databaseUrl',
      '*.DATABASE_URL',
      '*.redisUrl',
      '*.REDIS_URL',
      '*.connectionString',
      'req.body.password',
      'req.body.token',
    ],
    censor: '[REDACTED]',
  },
  base: env.NODE_ENV === 'production' ? undefined : { pid: false },
  timestamp: pino.stdTimeFunctions.isoTime,
});
