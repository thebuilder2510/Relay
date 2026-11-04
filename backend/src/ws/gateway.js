import { WebSocketServer, WebSocket } from 'ws';
import crypto from 'node:crypto';
import { env } from '../config/env.js';
import { logger } from '../core/utils/logger.js';
import { extractTokenFromCookie, verifyToken } from '../core/utils/jwt.js';
import { isAllowedOrigin } from '../core/utils/origin.js';
import { getClientIp } from '../core/utils/ip.js';
import { consumeRateLimit } from '../core/middleware/rateLimiter.js';
import { connectionManager } from './connectionManager.js';
import {
  wsEnvelopeSchema,
  formatWsError,
  sendMessagePayloadSchema,
  formatWsAck,
  formatWsReceiveMessage,
} from './validator.js';
import { messagesService } from '../modules/messages/service.js';
import { usersService } from '../modules/users/service.js';
import { AppError } from '../core/errors/appError.js';
import { ERROR_CODES } from '../core/errors/errorCodes.js';

let wss = null;
let isShuttingDown = false;
let currentServer = null;
let currentUpgradeHandler = null;

/**
 * Rejects an HTTP upgrade request before switching protocols.
 *
 * @param {import('net').Socket} socket - Raw TCP socket
 * @param {number} statusCode - HTTP status code
 * @param {string} statusText - HTTP status message
 * @param {Record<string, string|number>} [headers={}] - Optional HTTP headers
 */
function rejectUpgrade(socket, statusCode, statusText, headers = {}) {
  if (socket.writable) {
    const headerLines = Object.entries(headers)
      .map(([k, v]) => `${k}: ${v}\r\n`)
      .join('');
    socket.write(
      `HTTP/1.1 ${statusCode} ${statusText}\r\n${headerLines}Connection: close\r\nContent-Type: text/plain\r\n\r\n${statusText}`
    );
  }
  socket.destroy();
}

/**
 * Safely sends a frame over a WebSocket, handling socket readyState, synchronous exceptions,
 * and asynchronous delivery errors without throwing.
 *
 * @param {import('ws').WebSocket} ws
 * @param {string} frameString - Serialized frame
 * @returns {boolean} True if write was initiated; false otherwise
 */
export function sendWsSafe(ws, frameString) {
  if (!ws || ws.readyState !== WebSocket.OPEN) {
    return false;
  }
  try {
    ws.send(frameString, (err) => {
      if (err) {
        logger.warn({ err: err.message, connectionId: ws.id }, 'Async WebSocket send error');
      }
    });
    return true;
  } catch (err) {
    logger.warn({ err: err.message, connectionId: ws.id }, 'Sync WebSocket send error');
    return false;
  }
}

/**
 * Creates and mounts the WebSocket gateway on the existing HTTP server.
 *
 * @param {Object} options
 * @param {import('http').Server} options.server - The shared Node HTTP server
 * @returns {WebSocketServer}
 */
export function createWebSocketGateway({ server }) {
  isShuttingDown = false;

  if (currentServer && currentUpgradeHandler) {
    currentServer.removeListener('upgrade', currentUpgradeHandler);
  }
  currentServer = server;

  wss = new WebSocketServer({
    noServer: true,
    maxPayload: env.WS_MAX_FRAME_BYTES,
  });

  currentUpgradeHandler = async (req, socket, head) => {
    // 1. Enforce handshake timeout: destroy raw socket if handshake hangs
    const onTimeout = () => {
      logger.warn('WebSocket handshake timed out; destroying socket');
      socket.destroy();
    };
    socket.setTimeout(env.WS_HANDSHAKE_TIMEOUT_MS);
    socket.once('timeout', onTimeout);

    const cleanupTimeout = () => {
      socket.removeListener('timeout', onTimeout);
      socket.setTimeout(0);
    };

    try {
      // 2. Reject new upgrades if server is shutting down
      if (isShuttingDown) {
        cleanupTimeout();
        return rejectUpgrade(socket, 503, 'Service Unavailable');
      }

      // 3. Verify path matches /ws
      const url = new URL(req.url, 'http://localhost');
      if (url.pathname !== '/ws') {
        cleanupTimeout();
        return rejectUpgrade(socket, 404, 'Not Found');
      }

      // 4. Validate Origin against frontend allowlist
      if (!isAllowedOrigin(req.headers.origin)) {
        cleanupTimeout();
        return rejectUpgrade(socket, 403, 'Forbidden');
      }

      // 5. Resolve client IP according to proxy-trust configuration
      const clientIp = getClientIp(req);

      // 6. Redis-backed IP handshake limit: 30 attempts per IP per 60 seconds
      // Must be charged first, including failed authentication attempts
      const ipRateKey = `relay:ratelimit:ws_handshake:ip:${clientIp}`;
      let ipRate;
      try {
        ipRate = await consumeRateLimit({
          key: ipRateKey,
          windowSeconds: 60,
          maxRequests: 30,
          dimensionName: 'ws_handshake_ip',
        });
      } catch (err) {
        // Redis failure: fail closed with 503
        cleanupTimeout();
        return rejectUpgrade(socket, 503, 'Service Unavailable');
      }

      if (!ipRate.allowed) {
        cleanupTimeout();
        return rejectUpgrade(socket, 429, 'Too Many Requests', {
          'Retry-After': ipRate.retryAfter,
        });
      }

      // 7. Enforce simultaneous IP connection cap (max 20 per IP)
      if (connectionManager.getIpConnectionCount(clientIp) >= env.WS_MAX_CONNECTIONS_PER_IP) {
        cleanupTimeout();
        return rejectUpgrade(socket, 429, 'Too Many Requests');
      }

      // 8. Reject tokens in query parameters; strictly require cookie authentication
      if (url.searchParams.has('token')) {
        cleanupTimeout();
        return rejectUpgrade(socket, 401, 'Unauthorized');
      }

      // 9. Parse and extract token from cookie header
      let token = null;
      try {
        token = extractTokenFromCookie(req.headers.cookie);
      } catch (err) {
        // E.g. duplicate token cookies
        cleanupTimeout();
        return rejectUpgrade(socket, 401, 'Unauthorized');
      }

      if (!token) {
        cleanupTimeout();
        return rejectUpgrade(socket, 401, 'Unauthorized');
      }

      // 10. Verify JWT signature, expiration, and payload schema
      let authContext = null;
      try {
        authContext = verifyToken(token);
      } catch (err) {
        cleanupTimeout();
        return rejectUpgrade(socket, 401, 'Unauthorized');
      }

      const userId = authContext.userId;

      // 11. Redis-backed user handshake limit: 10 attempts per verified user per 60 seconds
      const userRateKey = `relay:ratelimit:ws_handshake:user:${userId}`;
      let userRate;
      try {
        userRate = await consumeRateLimit({
          key: userRateKey,
          windowSeconds: 60,
          maxRequests: 10,
          dimensionName: 'ws_handshake_user',
        });
      } catch (err) {
        cleanupTimeout();
        return rejectUpgrade(socket, 503, 'Service Unavailable');
      }

      if (!userRate.allowed) {
        cleanupTimeout();
        return rejectUpgrade(socket, 429, 'Too Many Requests', {
          'Retry-After': userRate.retryAfter,
        });
      }

      // 12. Enforce simultaneous user connection cap (max 5 per user)
      if (connectionManager.getUserConnectionCount(userId) >= env.WS_MAX_CONNECTIONS_PER_USER) {
        cleanupTimeout();
        return rejectUpgrade(socket, 429, 'Too Many Requests');
      }

      // 13. All pre-upgrade checks passed: complete upgrade
      cleanupTimeout();
      wss.handleUpgrade(req, socket, head, (ws) => {
        wss.emit('connection', ws, req, authContext, clientIp);
      });
    } catch (err) {
      cleanupTimeout();
      logger.error({ err: err.message }, 'Unexpected error during WebSocket upgrade');
      rejectUpgrade(socket, 500, 'Internal Server Error');
    }
  };

  server.on('upgrade', currentUpgradeHandler);

  // Connection lifecycle and event dispatch
  wss.on('connection', (ws, req, authContext, clientIp) => {
    // Assign connection ID and metadata
    ws.id = crypto.randomUUID();
    ws.userId = authContext.userId;
    ws.clientIp = clientIp;
    ws.tokenExp = authContext.exp;
    ws.isAlive = true;
    ws._cleanedUp = false;

    // Idempotent socket cleanup
    const cleanup = () => {
      if (ws._cleanedUp) return;
      ws._cleanedUp = true;

      if (ws.expiryTimer) {
        clearTimeout(ws.expiryTimer);
        ws.expiryTimer = null;
      }

      connectionManager.unregister(ws);
    };

    ws.on('close', cleanup);
    ws.on('error', (err) => {
      logger.warn({ err: err.message, connectionId: ws.id }, 'WebSocket connection error');
      cleanup();
    });

    // Register socket in local connection manager
    connectionManager.register(ws);

    // Schedule socket closure at JWT expiry
    const msUntilExpiry = authContext.exp * 1000 - Date.now();
    if (msUntilExpiry <= 0) {
      ws.close(4001, 'AUTH_EXPIRED');
      return;
    }

    ws.expiryTimer = setTimeout(() => {
      logger.info({ connectionId: ws.id, userId: ws.userId }, 'JWT expired: closing WebSocket');
      ws.close(4001, 'AUTH_EXPIRED');
    }, msUntilExpiry);

    // Frame message handler
    ws.on('message', async (data, isBinary) => {
      try {
        let parsed;
        try {
          const text = isBinary ? data.toString() : data;
          parsed = JSON.parse(text);
        } catch (err) {
          sendWsSafe(
            ws,
            formatWsError({
              requestId: null,
              code: 'INVALID_JSON',
              message: 'Malformed JSON payload',
            })
          );
          return;
        }

        const result = wsEnvelopeSchema.safeParse(parsed);
        if (!result.success) {
          const reqId =
            parsed && typeof parsed === 'object' && typeof parsed.requestId === 'string'
              ? parsed.requestId
              : null;
          sendWsSafe(
            ws,
            formatWsError({
              requestId: reqId,
              code: 'VALIDATION_ERROR',
              message: 'Invalid event envelope',
            })
          );
          return;
        }

        const event = result.data;

        if (event.type === 'send_message') {
          // 1. Strict validation of send_message payload
          const payloadResult = sendMessagePayloadSchema.safeParse(event.payload);
          if (!payloadResult.success) {
            const firstIssue =
              payloadResult.error.issues[0]?.message || 'Invalid send_message payload';
            sendWsSafe(
              ws,
              formatWsError({
                requestId: event.requestId,
                code: 'VALIDATION_ERROR',
                message: firstIssue,
              })
            );
            return;
          }

          const { id, to, content } = payloadResult.data;

          // 2. Redis-backed user message-send rate limit: 30 sends per 60 seconds
          const rateKey = `relay:ratelimit:message_send:user:${ws.userId}`;
          let rateCheck;
          try {
            rateCheck = await consumeRateLimit({
              key: rateKey,
              windowSeconds: 60,
              maxRequests: 30,
              dimensionName: 'message_send_user',
            });
          } catch (err) {
            // Redis failure fails closed with DEPENDENCY_UNAVAILABLE
            sendWsSafe(
              ws,
              formatWsError({
                requestId: event.requestId,
                code: ERROR_CODES.DEPENDENCY_UNAVAILABLE,
                message: 'Rate limiting dependency unavailable',
              })
            );
            return;
          }

          if (!rateCheck.allowed) {
            sendWsSafe(
              ws,
              formatWsError({
                requestId: event.requestId,
                code: ERROR_CODES.RATE_LIMITED,
                message: 'Rate limit exceeded. Please try again later.',
              })
            );
            return;
          }

          // 3. Persist direct message with atomic PostgreSQL idempotency
          let sendResult;
          try {
            sendResult = await messagesService.sendDirectMessage({
              senderId: ws.userId,
              id,
              to,
              content,
            });
          } catch (err) {
            if (err instanceof AppError) {
              sendWsSafe(
                ws,
                formatWsError({
                  requestId: event.requestId,
                  code: err.code,
                  message: err.message,
                })
              );
            } else {
              logger.error(
                { err: err.message, requestId: event.requestId, senderId: ws.userId },
                'Failed to persist direct message'
              );
              sendWsSafe(
                ws,
                formatWsError({
                  requestId: event.requestId,
                  code: ERROR_CODES.INTERNAL_ERROR,
                  message: 'Internal server error',
                })
              );
            }
            return;
          }

          const { isDuplicate, message } = sendResult;

          // 4. Send direct success ACK to sender if socket remains open
          // ACK delivery failure is handled independently and does not prevent recipient notification
          sendWsSafe(
            ws,
            formatWsAck({
              requestId: event.requestId,
              event: 'send_message',
              status: 'accepted',
              messageId: message.id,
            })
          );

          // 5. Notify local recipient socket(s) on same instance (if not an idempotent duplicate)
          // Recipient notification proceeds even if sender disconnected or ACK failed
          if (!isDuplicate) {
            // Resolve sender display name with safe fallback
            if (!ws.userName) {
              try {
                const senderUser = await usersService.getById(ws.userId);
                ws.userName = senderUser?.name || 'Unknown';
              } catch (nameErr) {
                logger.warn(
                  { err: nameErr.message, userId: ws.userId },
                  'Failed to lookup sender display name; using fallback'
                );
                ws.userName = 'Unknown';
              }
            }

            const notificationFrame = formatWsReceiveMessage({
              id: message.id,
              from: message.senderId,
              name: ws.userName,
              content: message.content,
              createdAt: message.createdAt,
            });

            const recipientSockets = connectionManager.getUserConnections(to);
            for (const recipientWs of recipientSockets) {
              sendWsSafe(recipientWs, notificationFrame);
            }
          }

          return;
        }

        // Unsupported event
        sendWsSafe(
          ws,
          formatWsError({
            requestId: event.requestId,
            code: 'UNKNOWN_EVENT',
            message: `Unknown or unsupported event: ${event.type}`,
          })
        );
      } catch (unhandledErr) {
        logger.error(
          { err: unhandledErr.message },
          'Unexpected error in WebSocket message listener'
        );
      }
    });
  });

  return wss;
}

/**
 * Gracefully shuts down the WebSocket gateway.
 *
 * @param {number} [gracePeriodMs=2000] - Grace period before forcefully terminating sockets
 * @returns {Promise<void>}
 */
export async function closeWebSocketGateway(gracePeriodMs = 2000) {
  isShuttingDown = true;

  if (!wss) {
    connectionManager.clear();
    return;
  }

  logger.info('Closing WebSocket gateway and active connections...');

  const activeSockets = connectionManager.getAllConnections();

  // 1. Send close code 1001 to active sockets
  for (const ws of activeSockets) {
    try {
      if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
        ws.close(1001, 'Server shutting down');
      }
    } catch {}
  }

  // 2. Wait for a bounded grace period
  const boundedGrace = Math.min(Math.max(100, gracePeriodMs), 3000);
  await new Promise((resolve) => setTimeout(resolve, boundedGrace));

  // 3. Terminate any remaining open sockets
  for (const ws of activeSockets) {
    if (ws.readyState !== WebSocket.CLOSED) {
      try {
        ws.terminate();
      } catch {}
    }
  }

  // 4. Clear registry state
  connectionManager.clear();

  // 5. Close underlying WebSocket server
  await new Promise((resolve) => {
    wss.close(() => resolve());
  });

  if (currentServer && currentUpgradeHandler) {
    currentServer.removeListener('upgrade', currentUpgradeHandler);
    currentUpgradeHandler = null;
  }

  logger.info('WebSocket gateway shutdown complete');
}
