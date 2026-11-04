import { AppError } from '../errors/appError.js';
import { ERROR_CODES } from '../errors/errorCodes.js';
import { isAllowedOrigin } from '../utils/origin.js';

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

  // Reject untrusted Origin
  if (!isAllowedOrigin(originHeader)) {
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
