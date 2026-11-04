import Redis from 'ioredis';
import { env } from './env.js';
import { logger } from '../core/utils/logger.js';

/**
 * Factory function creating a configured ioredis client.
 *
 * @param {Object} [options={}] - Additional or override ioredis options
 * @returns {Redis}
 */
export function createRedisClient(options = {}) {
  const { url = env.REDIS_URL, ...restOptions } = options;
  const client = new Redis(url, {
    enableOfflineQueue: false,
    connectTimeout: 2000,
    maxRetriesPerRequest: 1,
    lazyConnect: true,
    retryStrategy(times) {
      // Bounded retry with exponential backoff up to 2 seconds
      return Math.min(times * 100, 2000);
    },
    ...restOptions,
  });

  client.on('error', (err) => {
    logger.warn({ err: err.message }, 'Redis client connection error');
  });

  client.on('connect', () => {
    logger.info('Connected to Redis');
  });

  return client;
}

// Primary client for general commands, rate limiting, and publishing
export const redis = createRedisClient();

// Dedicated subscriber client for Redis Pub/Sub channels
export const redisSubscriber = createRedisClient();

export async function checkHealth(timeoutMs = 2000) {
  let timer;
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error('Redis health check timed out')), timeoutMs);
  });

  try {
    const pingPromise = (async () => {
      if (redis.status !== 'ready' && redis.status !== 'connecting') {
        await redis.connect().catch(() => {});
      }
      const res = await redis.ping();
      return res === 'PONG';
    })();

    return await Promise.race([pingPromise, timeoutPromise]);
  } catch (err) {
    logger.warn({ err: err.message }, 'Redis health check failed');
    return false;
  } finally {
    clearTimeout(timer);
  }
}
