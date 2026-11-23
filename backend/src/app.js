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
import { authRouter } from './modules/auth/routes.js';
import { usersRouter } from './modules/users/routes.js';
import { messagesRouter } from './modules/messages/routes.js';
import { conversationsRouter } from './modules/conversations/routes.js';
import { groupsRouter } from './modules/groups/routes.js';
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
    '/auth/signup': {
      post: {
        tags: ['Authentication'],
        summary: 'Register a new user',
        description: 'Registers a new account with canonical E.164 phone number, sets HTTP-only token cookie, and returns user DTO.',
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['name', 'number', 'password'],
                properties: {
                  name: { type: 'string', example: 'Alice', maxLength: 100 },
                  number: { type: 'string', example: '+14155552671', description: 'International E.164 phone number with leading +' },
                  password: { type: 'string', example: 'secure-passphrase-with-unicode', minLength: 12, maxLength: 128 },
                },
              },
            },
          },
        },
        responses: {
          '201': {
            description: 'User created successfully',
            headers: {
              'Set-Cookie': {
                schema: { type: 'string', example: 'token=jwt.token.val; Path=/; HttpOnly; SameSite=Lax' },
              },
            },
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    user: {
                      type: 'object',
                      properties: {
                        id: { type: 'string', format: 'uuid' },
                        name: { type: 'string' },
                        number: { type: 'string' },
                      },
                    },
                  },
                },
              },
            },
          },
          '400': { description: 'Validation error (invalid phone or password outside 12-128 code points)' },
          '403': { description: 'Forbidden (missing or untrusted Origin header)' },
          '409': { description: 'Conflict (phone number already registered)' },
          '429': { description: 'Rate limit exceeded (IP or identifier limit exceeded)' },
          '503': { description: 'Required dependency unavailable' },
        },
      },
    },
    '/auth/signin': {
      post: {
        tags: ['Authentication'],
        summary: 'Authenticate existing user',
        description: 'Authenticates with canonical E.164 phone number and password, sets HTTP-only token cookie, and returns user DTO.',
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['number', 'password'],
                properties: {
                  number: { type: 'string', example: '+14155552671' },
                  password: { type: 'string', example: 'secure-passphrase-with-unicode', minLength: 12, maxLength: 128 },
                },
              },
            },
          },
        },
        responses: {
          '200': {
            description: 'Authentication successful',
            headers: {
              'Set-Cookie': {
                schema: { type: 'string', example: 'token=jwt.token.val; Path=/; HttpOnly; SameSite=Lax' },
              },
            },
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    user: {
                      type: 'object',
                      properties: {
                        id: { type: 'string', format: 'uuid' },
                        name: { type: 'string' },
                        number: { type: 'string' },
                      },
                    },
                  },
                },
              },
            },
          },
          '400': { description: 'Validation error' },
          '401': { description: 'Invalid phone number or password (generic anti-enumeration response)' },
          '403': { description: 'Forbidden (missing or untrusted Origin header)' },
          '429': { description: 'Rate limit exceeded' },
          '503': { description: 'Required dependency unavailable' },
        },
      },
    },
    '/auth/signout': {
      post: {
        tags: ['Authentication'],
        summary: 'Sign out and clear session cookie',
        description: 'Clears the HTTP-only token cookie using identical cookie attributes. Idempotent. Unauthenticated requests are unmetered; authenticated requests are charged to general mutation limits.',
        responses: {
          '204': {
            description: 'Session cookie cleared successfully',
            headers: {
              'Set-Cookie': {
                schema: { type: 'string', example: 'token=; Path=/; Expires=Thu, 01 Jan 1970 00:00:00 GMT; HttpOnly; SameSite=Lax' },
              },
            },
          },
          '403': { description: 'Forbidden (missing or untrusted Origin header)' },
          '429': { description: 'Rate limit exceeded (authenticated mutation limit)' },
          '503': { description: 'Required dependency unavailable' },
        },
      },
    },
    '/auth/me': {
      get: {
        tags: ['Authentication'],
        summary: 'Get current authenticated user profile',
        description: 'Returns the current user profile (id, name, number). Requires valid cookie authentication.',
        responses: {
          '200': {
            description: 'Current user profile',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    user: {
                      type: 'object',
                      properties: {
                        id: { type: 'string', format: 'uuid' },
                        name: { type: 'string' },
                        number: { type: 'string' },
                      },
                    },
                  },
                },
              },
            },
          },
          '401': { description: 'Missing or invalid authentication token' },
          '404': { description: 'User account not found' },
        },
      },
    },
    '/users': {
      get: {
        tags: ['Users'],
        summary: 'List users in directory',
        description: 'Returns keyset-paginated list of users excluding caller. Contains only public fields (id, name).',
        parameters: [
          {
            name: 'limit',
            in: 'query',
            description: 'Number of results (1–100, default 50)',
            schema: { type: 'integer', minimum: 1, maximum: 100, default: 50 },
          },
          {
            name: 'cursor',
            in: 'query',
            description: 'Opaque keyset pagination cursor from previous page',
            schema: { type: 'string' },
          },
          {
            name: 'search',
            in: 'query',
            description: 'Optional case-insensitive name prefix filter',
            schema: { type: 'string' },
          },
        ],
        responses: {
          '200': {
            description: 'Paginated user directory',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    users: {
                      type: 'array',
                      items: {
                        type: 'object',
                        properties: {
                          id: { type: 'string', format: 'uuid' },
                          name: { type: 'string' },
                        },
                      },
                    },
                    page: {
                      type: 'object',
                      properties: {
                        limit: { type: 'integer' },
                        nextCursor: { type: 'string', nullable: true },
                      },
                    },
                  },
                },
              },
            },
          },
          '400': { description: 'Validation error (invalid limit or malformed cursor)' },
          '401': { description: 'Missing or invalid authentication token' },
          '429': { description: 'Rate limit exceeded' },
          '500': { description: 'Internal server error' },
        },
      },
    },
    '/messages': {
      get: {
        tags: ['Messages'],
        summary: 'List direct message history',
        description: 'Returns keyset-paginated direct message history between authenticated user and target user in ascending chronological order.',
        parameters: [
          {
            name: 'userId',
            in: 'query',
            required: true,
            description: 'Target participant UUID',
            schema: { type: 'string', format: 'uuid' },
          },
          {
            name: 'limit',
            in: 'query',
            description: 'Number of messages to return (1–100, default 50)',
            schema: { type: 'integer', minimum: 1, maximum: 100, default: 50 },
          },
          {
            name: 'before',
            in: 'query',
            description: 'Opaque keyset pagination cursor for retrieving older messages',
            schema: { type: 'string' },
          },
        ],
        responses: {
          '200': {
            description: 'Paginated message history',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    messages: {
                      type: 'array',
                      items: {
                        type: 'object',
                        properties: {
                          id: { type: 'string', format: 'uuid' },
                          senderId: { type: 'string', format: 'uuid' },
                          receiverId: { type: 'string', format: 'uuid' },
                          content: { type: 'string' },
                          createdAt: { type: 'string', format: 'date-time' },
                          deliveredAt: { type: 'string', format: 'date-time', nullable: true },
                          readAt: { type: 'string', format: 'date-time', nullable: true },
                        },
                      },
                    },
                    page: {
                      type: 'object',
                      properties: {
                        limit: { type: 'integer' },
                        hasMore: { type: 'boolean' },
                        nextBefore: { type: 'string', nullable: true },
                      },
                    },
                  },
                },
              },
            },
          },
          '400': { description: 'Validation error (invalid userId UUID, limit outside 1-100, malformed cursor, or self-chat)' },
          '401': { description: 'Missing or invalid authentication token' },
          '404': { description: 'Target user not found' },
          '429': { description: 'Rate limit exceeded' },
          '500': { description: 'Internal server error' },
        },
      },
    },
    '/conversations': {
      get: {
        tags: ['Conversations'],
        summary: 'List direct conversations',
        description: 'Returns keyset-paginated list of direct conversations for the authenticated user ordered by latest activity.',
        parameters: [
          {
            name: 'limit',
            in: 'query',
            description: 'Number of conversations to return (1–100, default 50)',
            schema: { type: 'integer', minimum: 1, maximum: 100, default: 50 },
          },
          {
            name: 'cursor',
            in: 'query',
            description: 'Opaque base64url keyset cursor from previous page',
            schema: { type: 'string' },
          },
        ],
        responses: {
          '200': {
            description: 'Paginated direct conversations',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    conversations: {
                      type: 'array',
                      items: {
                        type: 'object',
                        properties: {
                          id: { type: 'string', format: 'uuid' },
                          otherParticipant: {
                            type: 'object',
                            properties: {
                              id: { type: 'string', format: 'uuid' },
                              name: { type: 'string' },
                            },
                          },
                          lastMessage: {
                            type: 'object',
                            properties: {
                              id: { type: 'string', format: 'uuid' },
                              senderId: { type: 'string', format: 'uuid' },
                              content: { type: 'string' },
                              createdAt: { type: 'string', format: 'date-time' },
                            },
                          },
                          lastMessageAt: { type: 'string', format: 'date-time' },
                          createdAt: { type: 'string', format: 'date-time' },
                          updatedAt: { type: 'string', format: 'date-time' },
                        },
                      },
                    },
                    page: {
                      type: 'object',
                      properties: {
                        limit: { type: 'integer' },
                        nextCursor: { type: 'string', nullable: true },
                      },
                    },
                  },
                },
              },
            },
          },
          '400': { description: 'Validation error (invalid limit or malformed cursor)' },
          '401': { description: 'Missing or invalid authentication token' },
          '429': { description: 'Rate limit exceeded' },
          '500': { description: 'Internal server error' },
        },
      },
    },
    '/api/v1/groups': {
      post: {
        summary: 'Create group',
        tags: ['Groups'],
        security: [{ authCookie: [] }],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['name'],
                properties: {
                  name: { type: 'string', minLength: 1, maxLength: 100 },
                  memberIds: {
                    type: 'array',
                    items: { type: 'string', format: 'uuid' },
                    default: [],
                  },
                },
              },
            },
          },
        },
        responses: {
          '201': {
            description: 'Group created successfully',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    group: {
                      type: 'object',
                      properties: {
                        id: { type: 'string', format: 'uuid' },
                        name: { type: 'string' },
                        createdAt: { type: 'string', format: 'date-time' },
                      },
                    },
                  },
                },
              },
            },
          },
          '400': { description: 'Validation error (empty name or capacity exceeded)' },
          '401': { description: 'Missing or invalid authentication token' },
          '404': { description: 'One or more referenced users not found' },
          '429': { description: 'Rate limit exceeded' },
          '500': { description: 'Internal server error' },
        },
      },
      get: {
        summary: 'List groups',
        tags: ['Groups'],
        security: [{ authCookie: [] }],
        responses: {
          '200': {
            description: 'List of groups caller belongs to',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    groups: {
                      type: 'array',
                      items: {
                        type: 'object',
                        properties: {
                          id: { type: 'string', format: 'uuid' },
                          name: { type: 'string' },
                          role: { type: 'string', enum: ['ADMIN', 'MEMBER'] },
                        },
                      },
                    },
                  },
                },
              },
            },
          },
          '401': { description: 'Missing or invalid authentication token' },
          '500': { description: 'Internal server error' },
        },
      },
    },
    '/api/v1/groups/{groupId}': {
      get: {
        summary: 'Get group details',
        tags: ['Groups'],
        security: [{ authCookie: [] }],
        parameters: [
          {
            name: 'groupId',
            in: 'path',
            required: true,
            schema: { type: 'string', format: 'uuid' },
          },
        ],
        responses: {
          '200': {
            description: 'Group details with member list',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    group: {
                      type: 'object',
                      properties: {
                        id: { type: 'string', format: 'uuid' },
                        name: { type: 'string' },
                        members: {
                          type: 'array',
                          items: {
                            type: 'object',
                            properties: {
                              userId: { type: 'string', format: 'uuid' },
                              name: { type: 'string' },
                              role: { type: 'string', enum: ['ADMIN', 'MEMBER'] },
                            },
                          },
                        },
                      },
                    },
                  },
                },
              },
            },
          },
          '401': { description: 'Missing or invalid authentication token' },
          '404': { description: 'Group not found or caller not a member (concealed)' },
          '500': { description: 'Internal server error' },
        },
      },
      delete: {
        summary: 'Delete group',
        tags: ['Groups'],
        security: [{ authCookie: [] }],
        parameters: [
          {
            name: 'groupId',
            in: 'path',
            required: true,
            schema: { type: 'string', format: 'uuid' },
          },
        ],
        responses: {
          '204': { description: 'Group deleted successfully' },
          '401': { description: 'Missing or invalid authentication token' },
          '403': { description: 'Admin privileges required' },
          '404': { description: 'Group not found or caller not a member' },
          '429': { description: 'Rate limit exceeded' },
          '500': { description: 'Internal server error' },
        },
      },
    },
    '/api/v1/groups/{groupId}/members': {
      post: {
        summary: 'Add group member',
        tags: ['Groups'],
        security: [{ authCookie: [] }],
        parameters: [
          {
            name: 'groupId',
            in: 'path',
            required: true,
            schema: { type: 'string', format: 'uuid' },
          },
        ],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['userId'],
                properties: {
                  userId: { type: 'string', format: 'uuid' },
                },
              },
            },
          },
        },
        responses: {
          '201': { description: 'Member added successfully' },
          '400': { description: 'Group capacity exceeded' },
          '401': { description: 'Missing or invalid authentication token' },
          '403': { description: 'Admin privileges required' },
          '404': { description: 'Group or target user not found' },
          '409': { description: 'Target user is already a member' },
          '429': { description: 'Rate limit exceeded' },
          '500': { description: 'Internal server error' },
        },
      },
    },
    '/api/v1/groups/{groupId}/members/{userId}': {
      delete: {
        summary: 'Remove group member or self-leave',
        tags: ['Groups'],
        security: [{ authCookie: [] }],
        parameters: [
          {
            name: 'groupId',
            in: 'path',
            required: true,
            schema: { type: 'string', format: 'uuid' },
          },
          {
            name: 'userId',
            in: 'path',
            required: true,
            schema: { type: 'string', format: 'uuid' },
          },
        ],
        responses: {
          '204': { description: 'Member removed or left successfully' },
          '401': { description: 'Missing or invalid authentication token' },
          '403': { description: 'Admin privileges required to remove another member' },
          '404': { description: 'Group or member not found' },
          '409': { description: 'Cannot remove or leave as last admin' },
          '429': { description: 'Rate limit exceeded' },
          '500': { description: 'Internal server error' },
        },
      },
      patch: {
        summary: 'Change member role',
        tags: ['Groups'],
        security: [{ authCookie: [] }],
        parameters: [
          {
            name: 'groupId',
            in: 'path',
            required: true,
            schema: { type: 'string', format: 'uuid' },
          },
          {
            name: 'userId',
            in: 'path',
            required: true,
            schema: { type: 'string', format: 'uuid' },
          },
        ],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['role'],
                properties: {
                  role: { type: 'string', enum: ['ADMIN', 'MEMBER'] },
                },
              },
            },
          },
        },
        responses: {
          '200': {
            description: 'Member role updated successfully',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    member: {
                      type: 'object',
                      properties: {
                        userId: { type: 'string', format: 'uuid' },
                        role: { type: 'string', enum: ['ADMIN', 'MEMBER'] },
                      },
                    },
                  },
                },
              },
            },
          },
          '400': { description: 'Invalid role' },
          '401': { description: 'Missing or invalid authentication token' },
          '403': { description: 'Admin privileges required' },
          '404': { description: 'Group or member not found' },
          '409': { description: 'Cannot demote the last admin' },
          '429': { description: 'Rate limit exceeded' },
          '500': { description: 'Internal server error' },
        },
      },
    },
    '/api/v1/groups/{groupId}/messages': {
      get: {
        summary: 'List group message history with keyset pagination',
        tags: ['Groups'],
        security: [{ authCookie: [] }],
        parameters: [
          {
            name: 'groupId',
            in: 'path',
            required: true,
            schema: { type: 'string', format: 'uuid' },
          },
          {
            name: 'limit',
            in: 'query',
            required: false,
            schema: { type: 'integer', minimum: 1, maximum: 100, default: 50 },
            description: 'Number of messages to return (1-100, default 50)',
          },
          {
            name: 'before',
            in: 'query',
            required: false,
            schema: { type: 'string' },
            description: 'Opaque base64url keyset cursor for backward pagination',
          },
        ],
        responses: {
          '200': {
            description: 'List of messages with pagination metadata in chronological order',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    messages: {
                      type: 'array',
                      items: {
                        type: 'object',
                        properties: {
                          id: { type: 'string', format: 'uuid' },
                          groupId: { type: 'string', format: 'uuid' },
                          senderId: { type: 'string', format: 'uuid' },
                          content: { type: 'string' },
                          createdAt: { type: 'string', format: 'date-time' },
                        },
                      },
                    },
                    page: {
                      type: 'object',
                      properties: {
                        limit: { type: 'integer' },
                        hasMore: { type: 'boolean' },
                        nextBefore: { type: 'string', nullable: true },
                      },
                    },
                  },
                },
              },
            },
          },
          '400': { description: 'Validation error' },
          '401': { description: 'Missing or invalid authentication token' },
          '404': { description: 'Group not found or caller is not a member' },
          '500': { description: 'Internal server error' },
        },
      },
    },
  },
};

app.use('/api/docs', swaggerUi.serve, swaggerUi.setup(openApiSpec));

// -------------------------------------------------------------
// Feature Routes
// -------------------------------------------------------------

app.use('/api/v1/auth', authRouter);
app.use('/api/v1/users', usersRouter);
app.use('/api/v1/messages', messagesRouter);
app.use('/api/v1/conversations', conversationsRouter);
app.use('/api/v1/groups', groupsRouter);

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
