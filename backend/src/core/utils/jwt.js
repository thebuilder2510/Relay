import jwt from 'jsonwebtoken';
import { env } from '../../config/env.js';
import { AppError } from '../errors/appError.js';
import { ERROR_CODES } from '../errors/errorCodes.js';

/**
 * Sign a JWT for a user subject.
 *
 * Rules:
 * - Restricted strictly to HS256 algorithm.
 * - `sub` is strictly the validated user ID.
 * - Configured expiration policy enforced (or test override).
 *
 * @param {string} userId - User UUID
 * @param {string} [customExpiresIn] - Test-only override (defaults to env.JWT_EXPIRES_IN)
 * @returns {string} Signed JWT string
 */
export function signToken(userId, customExpiresIn = null) {
  if (!userId || typeof userId !== 'string' || userId.trim() === '') {
    throw new Error('User ID must be a non-empty string');
  }

  const expiresIn = customExpiresIn || env.JWT_EXPIRES_IN;

  return jwt.sign({ sub: userId }, env.JWT_SECRET, {
    algorithm: 'HS256',
    expiresIn,
  });
}

/**
 * Shared helper to extract the 'token' cookie value from a Cookie header string.
 *
 * Invariant:
 * - Reject duplicate 'token' cookies rather than selecting one arbitrarily.
 *
 * @param {string} [cookieHeader] - Raw Cookie header string
 * @returns {string|null} The token string, or null if absent
 * @throws {AppError} 401 UNAUTHENTICATED if duplicate token cookies exist
 */
export function extractTokenFromCookie(cookieHeader) {
  if (!cookieHeader || typeof cookieHeader !== 'string') {
    return null;
  }

  const tokenValues = [];
  const parts = cookieHeader.split(';');

  for (const part of parts) {
    const trimmed = part.trim();
    if (!trimmed) continue;

    const eqIdx = trimmed.indexOf('=');
    if (eqIdx !== -1) {
      const name = trimmed.slice(0, eqIdx).trim();
      const val = trimmed.slice(eqIdx + 1).trim();

      if (name === 'token') {
        tokenValues.push(val);
      }
    }
  }

  // Reject duplicate token cookie entries
  if (tokenValues.length > 1) {
    throw new AppError(
      401,
      ERROR_CODES.UNAUTHENTICATED,
      'Invalid or expired token'
    );
  }

  return tokenValues[0] || null;
}

/**
 * Verify a JWT string.
 *
 * Invariant:
 * - Restricted strictly to HS256.
 * - Rejects expired, tampered, unsupported algorithm, and missing sub claim tokens.
 * - Returns uniform 401 UNAUTHENTICATED without exposing verification details.
 *
 * @param {string} token
 * @returns {{ userId: string, exp: number, iat: number }}
 */
export function verifyToken(token) {
  if (!token || typeof token !== 'string') {
    throw new AppError(
      401,
      ERROR_CODES.UNAUTHENTICATED,
      'Invalid or expired token'
    );
  }

  try {
    const decoded = jwt.verify(token, env.JWT_SECRET, {
      algorithms: ['HS256'],
    });

    if (
      !decoded ||
      typeof decoded !== 'object' ||
      !decoded.sub ||
      typeof decoded.sub !== 'string' ||
      decoded.sub.trim() === ''
    ) {
      throw new AppError(
        401,
        ERROR_CODES.UNAUTHENTICATED,
        'Invalid or expired token'
      );
    }

    return {
      userId: decoded.sub,
      exp: decoded.exp,
      iat: decoded.iat,
    };
  } catch (err) {
    if (err instanceof AppError) {
      throw err;
    }
    // Mask all JsonWebTokenError / TokenExpiredError details under uniform 401
    throw new AppError(
      401,
      ERROR_CODES.UNAUTHENTICATED,
      'Invalid or expired token'
    );
  }
}
