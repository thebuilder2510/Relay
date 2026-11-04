import { AppError } from '../errors/appError.js';
import { ERROR_CODES } from '../errors/errorCodes.js';

/**
 * Express middleware to validate request body against a Zod schema.
 * Replaces req.body with parsed/sanitized result on success.
 * Forwards 400 VALIDATION_ERROR on validation failure.
 *
 * @param {import('zod').ZodSchema} schema
 */
export function validate(schema) {
  return (req, res, next) => {
    const result = schema.safeParse(req.body);
    if (!result.success) {
      return next(
        new AppError(
          400,
          ERROR_CODES.VALIDATION_ERROR,
          'Request validation failed',
          result.error.format()
        )
      );
    }
    req.body = result.data;
    return next();
  };
}

/**
 * Express middleware to validate request query parameters against a Zod schema.
 * Replaces req.query with parsed/coerced result on success.
 * Forwards 400 VALIDATION_ERROR on validation failure.
 *
 * @param {import('zod').ZodSchema} schema
 */
export function validateQuery(schema) {
  return (req, res, next) => {
    const result = schema.safeParse(req.query);
    if (!result.success) {
      return next(
        new AppError(
          400,
          ERROR_CODES.VALIDATION_ERROR,
          'Request validation failed',
          result.error.format()
        )
      );
    }
    req.query = result.data;
    return next();
  };
}

/**
 * Express middleware to validate request route parameters against a Zod schema.
 * Replaces req.params with parsed/sanitized result on success.
 * Forwards 400 VALIDATION_ERROR on validation failure.
 *
 * @param {import('zod').ZodSchema} schema
 */
export function validateParams(schema) {
  return (req, res, next) => {
    const result = schema.safeParse(req.params);
    if (!result.success) {
      return next(
        new AppError(
          400,
          ERROR_CODES.VALIDATION_ERROR,
          'Route parameter validation failed',
          result.error.format()
        )
      );
    }
    req.params = result.data;
    return next();
  };
}
