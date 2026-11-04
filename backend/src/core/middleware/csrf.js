import { env } from '../../config/env.js';
import { AppError } from '../errors/appError.js';
import { ERROR_CODES } from '../errors/errorCodes.js';

const MUTATING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

export function validateOrigin(req, res, next) {
  // Safe read methods skip Origin validation
  if (!MUTATING_METHODS.has(req.method)) {
    return next();
  }

  const originHeader = req.headers.origin;

  // Reject absent Origin header on mutating requests
  if (!originHeader) {
    return next(
      new AppError(
        403,
        ERROR_CODES.FORBIDDEN,
        'Origin header is required for state-changing requests'
      )
    );
  }

  const allowedOrigins = env.CORS_ORIGIN.split(',').map((o) => o.trim());

  // Reject untrusted Origin
  if (!allowedOrigins.includes(originHeader)) {
    return next(
      new AppError(
        403,
        ERROR_CODES.FORBIDDEN,
        'Untrusted request origin'
      )
    );
  }

  return next();
}
