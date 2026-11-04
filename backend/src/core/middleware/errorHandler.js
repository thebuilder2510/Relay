import { ZodError } from 'zod';
import { AppError } from '../errors/appError.js';
import { ERROR_CODES } from '../errors/errorCodes.js';
import { logger } from '../utils/logger.js';

export function errorHandler(err, req, res, next) {
  const correlationId = req.id || req.headers['x-request-id'] || 'system';

  let statusCode = 500;
  let code = ERROR_CODES.INTERNAL_ERROR;
  let message = 'An unexpected internal server error occurred';
  let details = {};

  if (err instanceof AppError) {
    statusCode = err.statusCode;
    code = err.code;
    message = err.message;
    details = err.details || {};
  } else if (err instanceof ZodError) {
    statusCode = 400;
    code = ERROR_CODES.VALIDATION_ERROR;
    message = 'Request validation failed';
    details = err.flatten();
  } else if (err.type === 'entity.parse.failed') {
    // Malformed JSON body
    statusCode = 400;
    code = ERROR_CODES.VALIDATION_ERROR;
    message = 'Malformed JSON payload';
  }

  if (statusCode >= 500) {
    logger.error(
      {
        err: err.message,
        stack: err.stack,
        correlationId,
        method: req.method,
        url: req.originalUrl,
      },
      'Unhandled internal server error'
    );
  } else {
    logger.warn(
      {
        code,
        message,
        correlationId,
        method: req.method,
        url: req.originalUrl,
      },
      'Operational error handled'
    );
  }

  res.status(statusCode).json({
    error: {
      code,
      message,
      details,
    },
  });
}
