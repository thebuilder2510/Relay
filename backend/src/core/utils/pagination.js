import { AppError } from '../errors/appError.js';
import { ERROR_CODES } from '../errors/errorCodes.js';

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const ISO_TIMESTAMP_REGEX =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,6})?Z$/;

/**
 * Encodes a keyset cursor into an opaque base64url string.
 * Preserves the exact PostgreSQL microsecond timestamp text.
 *
 * @param {Object} params
 * @param {string} params.createdAt - Exact UTC timestamp string (e.g. '2026-11-04T10:00:00.123456Z')
 * @param {string} params.id - Row UUID
 * @returns {string} base64url-encoded cursor
 */
export function encodeCursor({ createdAt, id }) {
  if (!createdAt || !id) {
    throw new Error('Both createdAt and id are required to encode a cursor');
  }
  const payload = JSON.stringify({ createdAt, id });
  return Buffer.from(payload, 'utf8').toString('base64url');
}

/**
 * Decodes and validates an opaque base64url keyset cursor.
 *
 * @param {string} cursor
 * @returns {{ createdAt: string, id: string }} Decoded cursor properties
 * @throws {AppError} 400 VALIDATION_ERROR if the cursor is malformed or invalid
 */
export function decodeCursor(cursor) {
  if (typeof cursor !== 'string' || cursor.trim() === '') {
    throw new AppError(
      400,
      ERROR_CODES.VALIDATION_ERROR,
      'Invalid pagination cursor'
    );
  }

  try {
    const raw = Buffer.from(cursor, 'base64url').toString('utf8');
    const parsed = JSON.parse(raw);

    if (
      !parsed ||
      typeof parsed !== 'object' ||
      typeof parsed.createdAt !== 'string' ||
      typeof parsed.id !== 'string' ||
      !ISO_TIMESTAMP_REGEX.test(parsed.createdAt) ||
      !UUID_REGEX.test(parsed.id)
    ) {
      throw new Error('Invalid cursor payload structure');
    }

    return {
      createdAt: parsed.createdAt,
      id: parsed.id,
    };
  } catch (err) {
    if (err instanceof AppError) throw err;
    throw new AppError(
      400,
      ERROR_CODES.VALIDATION_ERROR,
      'Invalid pagination cursor'
    );
  }
}
