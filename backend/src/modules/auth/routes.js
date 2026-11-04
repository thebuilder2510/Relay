import { Router } from 'express';
import crypto from 'crypto';
import { env } from '../../config/env.js';
import { authController } from './controller.js';
import { signupSchema, signinSchema } from './validator.js';
import { validate } from '../../core/middleware/validate.js';
import { validateOrigin } from '../../core/middleware/csrf.js';
import { createRateLimiter } from '../../core/middleware/rateLimiter.js';
import { authenticate } from '../../core/middleware/authenticate.js';
import { extractTokenFromCookie, verifyToken } from '../../core/utils/jwt.js';
import { asyncHandler } from '../../core/utils/asyncHandler.js';
import { AppError } from '../../core/errors/appError.js';

export const authRouter = Router();

/**
 * Keyed HMAC helper to protect phone numbers from exposure in Redis rate-limit keys.
 * Uses dedicated RATE_LIMIT_HMAC_SECRET for cryptographic domain separation.
 *
 * @param {string} normalizedE164
 * @returns {string} Hex-encoded HMAC string
 */
export function hashRateLimitIdentifier(normalizedE164) {
  return crypto
    .createHmac('sha256', env.RATE_LIMIT_HMAC_SECRET)
    .update(normalizedE164)
    .digest('hex');
}

/**
 * Optional authentication middleware for endpoints like signout.
 * Safely ignores expected invalid/expired-token authentication failures (HTTP 401),
 * while letting unexpected operational errors propagate.
 */
export function authenticateOptional(req, res, next) {
  const cookieHeader = req.headers.cookie;

  let token;
  try {
    token = extractTokenFromCookie(cookieHeader);
  } catch (err) {
    if (err instanceof AppError && err.statusCode === 401) {
      req.user = undefined;
      return next();
    }
    return next(err);
  }

  if (!token) {
    req.user = undefined;
    return next();
  }

  try {
    const session = verifyToken(token);
    req.user = { id: session.userId };
    req.tokenExp = session.exp;
    return next();
  } catch (err) {
    if (err instanceof AppError && err.statusCode === 401) {
      req.user = undefined;
      return next();
    }
    return next(err);
  }
}

// -------------------------------------------------------------
// Rate Limiters
// -------------------------------------------------------------

// Signup: 5 requests per IP per 900 seconds
const signupIpLimiter = createRateLimiter({
  keyGenerator: (req) => req.ip,
  windowSeconds: 900,
  maxRequests: 5,
  dimensionName: 'signup:ip',
});

// Signup: 5 requests per normalized E.164 identifier per 900 seconds
const signupIdentifierLimiter = createRateLimiter({
  keyGenerator: (req) =>
    req.body?.number ? hashRateLimitIdentifier(req.body.number) : null,
  windowSeconds: 900,
  maxRequests: 5,
  dimensionName: 'signup:identifier',
});

// Signin: 10 attempts per IP per 900 seconds
const signinIpLimiter = createRateLimiter({
  keyGenerator: (req) => req.ip,
  windowSeconds: 900,
  maxRequests: 10,
  dimensionName: 'signin:ip',
});

// Signin: 10 attempts per normalized E.164 identifier per 900 seconds
const signinIdentifierLimiter = createRateLimiter({
  keyGenerator: (req) =>
    req.body?.number ? hashRateLimitIdentifier(req.body.number) : null,
  windowSeconds: 900,
  maxRequests: 10,
  dimensionName: 'signin:identifier',
});

// General authenticated mutation limits (applied to signout only when authenticated)
// 60 requests per authenticated user per 60 seconds
const mutationUserLimiter = createRateLimiter({
  keyGenerator: (req) => req.user?.id || null,
  windowSeconds: 60,
  maxRequests: 60,
  dimensionName: 'mutation:user',
});

// 120 requests per client IP per 60 seconds (charged only when user session exists)
const mutationIpLimiter = createRateLimiter({
  keyGenerator: (req) => (req.user ? req.ip : null),
  windowSeconds: 60,
  maxRequests: 120,
  dimensionName: 'mutation:ip',
});

// -------------------------------------------------------------
// Auth Routes
// -------------------------------------------------------------

// POST /api/v1/auth/signup
authRouter.post(
  '/signup',
  validateOrigin,
  signupIpLimiter,
  validate(signupSchema),
  signupIdentifierLimiter,
  asyncHandler(authController.signup)
);

// POST /api/v1/auth/signin
authRouter.post(
  '/signin',
  validateOrigin,
  signinIpLimiter,
  validate(signinSchema),
  signinIdentifierLimiter,
  asyncHandler(authController.signin)
);

// POST /api/v1/auth/signout
authRouter.post(
  '/signout',
  validateOrigin,
  authenticateOptional,
  mutationUserLimiter,
  mutationIpLimiter,
  asyncHandler(authController.signout)
);

// GET /api/v1/auth/me
authRouter.get(
  '/me',
  authenticate,
  asyncHandler(authController.me)
);
