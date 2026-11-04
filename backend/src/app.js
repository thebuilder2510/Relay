import express from 'express';
import helmet from 'helmet';
import cors from 'cors';
import cookieParser from 'cookie-parser';
import { pinoHttp } from 'pino-http';
import swaggerUi from 'swagger-ui-express';
import { env } from './config/env.js';
import { logger } from './core/utils/logger.js';
import { checkHealth as checkDbHealth } from './config/db.js';
import { checkHealth as checkRedisHealth } from './config/redis.js';
import { errorHandler } from './core/middleware/errorHandler.js';
import { validateOrigin } from './core/middleware/csrf.js';
import { createRateLimiter } from './core/middleware/rateLimiter.js';
import { authenticate } from './core/middleware/authenticate.js';
import { AppError } from './core/errors/appError.js';
import { ERROR_CODES } from './core/errors/errorCodes.js';

export const app = express();

// Apply validated trust proxy configuration
app.set('trust proxy', env.parsedTrustProxy);

// Standard security and parsing middleware
app.use(helmet());
app.use(
  cors({
    origin: env.CORS_ORIGIN.split(',').map((o) => o.trim()),
    credentials: true,
  })
);
app.use(cookieParser(env.COOKIE_SECRET));
app.use(express.json({ limit: '64kb' }));

// Structured HTTP request logging (disabled during tests to avoid log pollution)
if (env.NODE_ENV !== 'test') {
  app.use(
    pinoHttp({
      logger,
      autoLogging: {
        ignore: (req) => req.url.startsWith('/health/'),
      },
    })
  );
}

// -------------------------------------------------------------
// Operational Health Endpoints
// -------------------------------------------------------------

// Liveness check: verifies process event-loop responsiveness
app.get('/health/live', (req, res) => {
  res.status(200).json({ status: 'ok' });
});

// Readiness check: verifies PostgreSQL and Redis within bounded 2s timeout
app.get('/health/ready', async (req, res, next) => {
  try {
    const [dbHealthy, redisHealthy] = await Promise.all([
      checkDbHealth(2000),
      checkRedisHealth(2000),
    ]);

    if (dbHealthy && redisHealthy) {
      return res.status(200).json({ status: 'ready' });
    }

    return res.status(503).json({
      error: {
        code: ERROR_CODES.DEPENDENCY_UNAVAILABLE,
        message: 'Required dependency unavailable',
        details: {},
      },
    });
  } catch (err) {
    return next(
      new AppError(
        503,
        ERROR_CODES.DEPENDENCY_UNAVAILABLE,
        'Required dependency unavailable'
      )
    );
  }
});

// -------------------------------------------------------------
// OpenAPI / Swagger Documentation Bootstrap
// -------------------------------------------------------------

const openApiSpec = {
  openapi: '3.0.3',
  info: {
    title: 'Relay V1 HTTP API',
    version: '1.0.0',
    description: 'Relay real-time messaging platform API.',
  },
  servers: [{ url: '/api/v1' }],
  paths: {
    '/health/live': {
      get: {
        summary: 'Liveness check',
        responses: { '200': { description: 'Process alive' } },
      },
    },
    '/health/ready': {
      get: {
        summary: 'Readiness check',
        responses: {
          '200': { description: 'Dependencies ready' },
          '503': { description: 'Dependency unavailable' },
        },
      },
    },
  },
};

app.use('/api/docs', swaggerUi.serve, swaggerUi.setup(openApiSpec));

// -------------------------------------------------------------
// Test-Only Routes (Mounted STRICTLY under NODE_ENV === 'test')
// -------------------------------------------------------------

if (env.NODE_ENV === 'test') {
  // Test route to verify Origin/CSRF validation on mutating requests
  app.post('/api/v1/test/mutation', validateOrigin, (req, res) => {
    res.status(200).json({ status: 'ok' });
  });

  // Test route to verify atomic rate-limiter primitive (3 requests per 60s per IP)
  const testLimiter = createRateLimiter({
    keyGenerator: (req) => req.ip,
    windowSeconds: 60,
    maxRequests: 3,
    dimensionName: 'test',
  });

  app.get('/api/v1/test/rate-limit', testLimiter, (req, res) => {
    res.status(200).json({ status: 'ok' });
  });

  // Test route to verify HTTP authentication middleware
  app.get('/api/v1/test/auth-protected', authenticate, (req, res) => {
    res.status(200).json({ status: 'ok', user: req.user, tokenExp: req.tokenExp });
  });
}

// -------------------------------------------------------------
// 404 Handler and Centralized Error Handling
// -------------------------------------------------------------

app.use((req, res, next) => {
  next(new AppError(404, ERROR_CODES.NOT_FOUND, `Route not found: ${req.method} ${req.originalUrl}`));
});

app.use(errorHandler);
