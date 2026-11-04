import { env } from '../../config/env.js';

/**
 * Checks whether the given Origin header matches the configured CORS/frontend origin allowlist.
 *
 * @param {string} [originHeader] - Raw Origin header
 * @returns {boolean} True if origin is present and in allowlist, false otherwise
 */
export function isAllowedOrigin(originHeader) {
  if (!originHeader || typeof originHeader !== 'string') {
    return false;
  }

  const allowedOrigins = env.CORS_ORIGIN.split(',').map((o) => o.trim()).filter(Boolean);
  return allowedOrigins.includes(originHeader.trim());
}
