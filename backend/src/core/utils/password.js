import argon2 from 'argon2';
import { env } from '../../config/env.js';

/**
 * Hash a password using the approved Relay V1 Argon2id parameters.
 *
 * @param {string} plainTextPassword
 * @returns {Promise<string>} Encoded Argon2id hash string
 */
export async function hashPassword(plainTextPassword) {
  if (typeof plainTextPassword !== 'string' || plainTextPassword.length === 0) {
    throw new Error('Password must be a non-empty string');
  }

  return argon2.hash(plainTextPassword, {
    type: argon2.argon2id,
    memoryCost: env.ARGON2_MEMORY_KB,
    timeCost: env.ARGON2_TIME_COST,
    parallelism: env.ARGON2_PARALLELISM,
  });
}

/**
 * Verify a plain-text password against an Argon2id hash string.
 *
 * Behavior contract:
 * - Correct password: true
 * - Incorrect password: false
 * - Malformed stored hash: safe false
 * - Genuine Argon2 operational errors: propagated
 *
 * @param {string} hash
 * @param {string} plainTextPassword
 * @returns {Promise<boolean>}
 */
export async function verifyPassword(hash, plainTextPassword) {
  // Safe failure on malformed/missing stored hash
  if (!hash || typeof hash !== 'string' || !hash.startsWith('$argon2id$')) {
    return false;
  }

  if (typeof plainTextPassword !== 'string') {
    return false;
  }

  try {
    return await argon2.verify(hash, plainTextPassword);
  } catch (err) {
    // If argon2 reports a formatting or decoding failure (malformed hash), return false safely
    const isFormatError =
      err &&
      typeof err.message === 'string' &&
      (err.message.includes('format') ||
        err.message.includes('invalid') ||
        err.message.includes('corrupt') ||
        err.message.includes('malformed') ||
        err.message.includes('decoding'));

    if (isFormatError) {
      return false;
    }

    // Genuine operational errors (e.g. memory allocation failure) propagate
    throw err;
  }
}
