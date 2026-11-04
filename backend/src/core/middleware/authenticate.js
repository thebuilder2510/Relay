import { extractTokenFromCookie, verifyToken } from '../utils/jwt.js';
import { AppError } from '../errors/appError.js';
import { ERROR_CODES } from '../errors/errorCodes.js';

/**
 * Express authentication middleware.
 * Verifies JWT from the HTTP-only 'token' cookie and attaches user context.
 */
export function authenticate(req, res, next) {
  const cookieHeader = req.headers.cookie;

  let token;
  try {
    token = extractTokenFromCookie(cookieHeader);
  } catch (err) {
    return next(err);
  }

  if (!token) {
    return next(
      new AppError(
        401,
        ERROR_CODES.UNAUTHENTICATED,
        'Authentication required'
      )
    );
  }

  try {
    const session = verifyToken(token);
    req.user = { id: session.userId };
    req.tokenExp = session.exp;
    return next();
  } catch (err) {
    return next(err);
  }
}
