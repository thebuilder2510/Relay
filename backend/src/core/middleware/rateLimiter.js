import { redis } from '../../config/redis.js';
import { env } from '../../config/env.js';
import { AppError } from '../errors/appError.js';
import { ERROR_CODES } from '../errors/errorCodes.js';
import { logger } from '../utils/logger.js';

const RATE_LIMIT_LUA = `
local current = redis.call('INCR', KEYS[1])
if current == 1 then
    redis.call('EXPIRE', KEYS[1], tonumber(ARGV[1]))
end
local ttl = redis.call('TTL', KEYS[1])
return { current, ttl }
`;

/**
 * Atomically consumes a rate limit counter in Redis.
 * Fails closed with 503 AppError if Redis is offline, times out, or errors.
 *
 * @param {Object} options
 * @param {string} options.key - Redis key string
 * @param {number} options.windowSeconds - Window in seconds
 * @param {number} options.maxRequests - Max requests allowed
 * @param {string} [options.dimensionName='global'] - Dimension name for logging
 * @returns {Promise<{ allowed: boolean, current: number, ttl: number, retryAfter: number }>}
 */
export async function consumeRateLimit({
  key,
  windowSeconds,
  maxRequests,
  dimensionName = 'global',
}) {
  if (!env.RATE_LIMIT_ENABLED) {
    return { allowed: true, current: 0, ttl: windowSeconds, retryAfter: 0 };
  }

  let timer;
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(
      () => reject(new Error('Rate limiter Redis operation timed out')),
      2000
    );
  });

  try {
    const evalPromise = (async () => {
      if (redis.status !== 'ready' && redis.status !== 'connecting') {
        await redis.connect().catch(() => {});
      }
      return await redis.eval(RATE_LIMIT_LUA, 1, key, windowSeconds);
    })();

    const [current, ttl] = await Promise.race([evalPromise, timeoutPromise]);
    const allowed = current <= maxRequests;
    const retryAfter = ttl > 0 ? ttl : windowSeconds;

    return { allowed, current, ttl, retryAfter };
  } catch (err) {
    if (err instanceof AppError) {
      throw err;
    }
    logger.error(
      { err: err.message, dimension: dimensionName, key },
      'Rate limiter Redis failure: failing closed'
    );
    throw new AppError(
      503,
      ERROR_CODES.DEPENDENCY_UNAVAILABLE,
      'Required dependency unavailable'
    );
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Reusable rate-limiter primitive supporting independent dimensions.
 * Fails closed with 503 DEPENDENCY_UNAVAILABLE if Redis is offline or errors.
 *
 * @param {Object} options
 * @param {Function} options.keyGenerator - (req) => string (e.g. req.ip or req.user.id)
 * @param {number} options.windowSeconds - Rate limit window in seconds
 * @param {number} options.maxRequests - Maximum allowed requests in window
 * @param {string} options.dimensionName - Unique dimension prefix (e.g. 'ip', 'user')
 */
export function createRateLimiter({
  keyGenerator,
  windowSeconds,
  maxRequests,
  dimensionName = 'global',
}) {
  return async function rateLimiterMiddleware(req, res, next) {
    if (!env.RATE_LIMIT_ENABLED) {
      return next();
    }

    const identifier = keyGenerator(req);
    if (!identifier) {
      // If dimension identifier cannot be determined (e.g. unauthenticated optional user), skip this dimension
      return next();
    }

    const key = `relay:ratelimit:${dimensionName}:${identifier}`;

    try {
      const { allowed, current, retryAfter } = await consumeRateLimit({
        key,
        windowSeconds,
        maxRequests,
        dimensionName,
      });

      res.setHeader('X-RateLimit-Limit', maxRequests);
      res.setHeader('X-RateLimit-Remaining', Math.max(0, maxRequests - current));

      if (!allowed) {
        res.setHeader('Retry-After', retryAfter);
        return next(
          new AppError(
            429,
            ERROR_CODES.RATE_LIMITED,
            'Rate limit exceeded. Please try again later.',
            { retryAfter, dimension: dimensionName }
          )
        );
      }

      return next();
    } catch (err) {
      return next(err);
    }
  };
}

/**
 * General authenticated mutation rate limits:
 * - 60 requests per authenticated user per 60 seconds
 * - 120 requests per client IP per 60 seconds (charged only when user session exists)
 * Fails closed with 503 DEPENDENCY_UNAVAILABLE on Redis outage.
 */
export const mutationUserLimiter = createRateLimiter({
  keyGenerator: (req) => req.user?.id || null,
  windowSeconds: 60,
  maxRequests: 60,
  dimensionName: 'mutation:user',
});

export const mutationIpLimiter = createRateLimiter({
  keyGenerator: (req) => (req.user ? req.ip : null),
  windowSeconds: 60,
  maxRequests: 120,
  dimensionName: 'mutation:ip',
});

export const authenticatedMutationLimiter = [mutationUserLimiter, mutationIpLimiter];

