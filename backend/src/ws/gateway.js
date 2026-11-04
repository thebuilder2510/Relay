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
  sendGroupMessagePayloadSchema,
  formatWsAck,
} from './validator.js';
import { sendWsSafe } from './send.js';
import { messagesService } from '../modules/messages/service.js';
import { groupsService } from '../modules/groups/service.js';
import { usersService } from '../modules/users/service.js';
import { AppError } from '../core/errors/appError.js';
import { ERROR_CODES } from '../core/errors/errorCodes.js';

export { sendWsSafe };

let wss = null;
let isShuttingDown = false;
let currentServer = null;
let currentUpgradeHandler = null;
let currentPubSub = null;
let currentCloseGateway = null;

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
 * Creates and mounts the WebSocket gateway on the existing HTTP server.
 *
 * @param {Object} options
 * @param {import('http').Server} options.server - The shared Node HTTP server
 * @param {Object} [options.pubsub=null] - Pub/Sub manager instance for distributed notifications
 * @param {Object} [options.connectionManager=connectionManager] - ConnectionManager instance
 * @returns {WebSocketServer}
 */
export function createWebSocketGateway({
  server,
  pubsub = null,
  connectionManager: cm = connectionManager,
}) {
  let isInstanceShuttingDown = false;

  const isPrimary = !currentServer || currentServer === server;

  if (isPrimary && currentUpgradeHandler) {
    currentServer.removeListener('upgrade', currentUpgradeHandler);
  }
  if (isPrimary) {
    currentServer = server;
    currentPubSub = pubsub;
    isShuttingDown = false;
  }

  const localWss = new WebSocketServer({
    noServer: true,
    maxPayload: env.WS_MAX_FRAME_BYTES,
  });
  if (isPrimary) {
    wss = localWss;
  }

  const upgradeHandler = async (req, socket, head) => {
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
      if (isInstanceShuttingDown || (isPrimary && isShuttingDown)) {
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
      if (cm.getIpConnectionCount(clientIp) >= env.WS_MAX_CONNECTIONS_PER_IP) {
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
      if (cm.getUserConnectionCount(userId) >= env.WS_MAX_CONNECTIONS_PER_USER) {
        cleanupTimeout();
        return rejectUpgrade(socket, 429, 'Too Many Requests');
      }

      // 13. All pre-upgrade checks passed: complete upgrade
      cleanupTimeout();
      localWss.handleUpgrade(req, socket, head, (ws) => {
        localWss.emit('connection', ws, req, authContext, clientIp);
      });
    } catch (err) {
      cleanupTimeout();
      logger.error({ err: err.message }, 'Unexpected error during WebSocket upgrade');
      rejectUpgrade(socket, 500, 'Internal Server Error');
    }
  };

  if (isPrimary) {
    currentUpgradeHandler = upgradeHandler;
  }
  server.on('upgrade', upgradeHandler);

  // Connection lifecycle and event dispatch
  localWss.on('connection', (ws, req, authContext, clientIp) => {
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

      cm.unregister(ws);
    };

    ws.on('close', cleanup);
    ws.on('error', (err) => {
      logger.warn({ err: err.message, connectionId: ws.id }, 'WebSocket connection error');
      cleanup();
    });

    // Register socket in connection manager
    cm.register(ws);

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

          // 5. Publish to Redis Pub/Sub if not an idempotent duplicate
          // Recipient delivery proceeds via Pub/Sub subscriber across instances (including same instance)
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

            const activePubSub = pubsub || currentPubSub;
            if (activePubSub) {
              try {
                await activePubSub.publishMessageCreated({
                  recipientUserId: to,
                  message: {
                    id: message.id,
                    from: message.senderId,
                    name: ws.userName,
                    content: message.content,
                    createdAt: message.createdAt,
                  },
                });
              } catch (pubErr) {
                logger.error(
                  { err: pubErr.message, messageId: message.id, recipientUserId: to },
                  'Failed to publish message_created to Pub/Sub'
                );
              }
            }
          }

          return;
        }

        if (event.type === 'send_group_message') {
          // 1. Strict validation of send_group_message payload
          const payloadResult = sendGroupMessagePayloadSchema.safeParse(event.payload);
          if (!payloadResult.success) {
            const firstIssue =
              payloadResult.error.issues[0]?.message || 'Invalid send_group_message payload';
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

          const { id, groupId, content } = payloadResult.data;

          // 2. Shared Redis-backed user message-send rate limit: 30 sends per 60 seconds across direct and group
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

          // 3. Persist group message with parent row locking, member authorization, and idempotency
          let sendResult;
          try {
            sendResult = await groupsService.sendGroupMessage({
              senderId: ws.userId,
              id,
              groupId,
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
                { err: err.message, requestId: event.requestId, senderId: ws.userId, groupId },
                'Failed to persist group message'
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

          const { isDuplicate, message, recipientUserIds, groupName, senderName } = sendResult;

          // 4. Send direct success ACK to sender on originating gateway
          sendWsSafe(
            ws,
            formatWsAck({
              requestId: event.requestId,
              event: 'send_group_message',
              status: 'accepted',
              messageId: message.id,
            })
          );

          // 5. Publish to Redis Pub/Sub if not an idempotent duplicate
          if (!isDuplicate) {
            const activePubSub = pubsub || currentPubSub;
            if (activePubSub && recipientUserIds && recipientUserIds.length > 0) {
              try {
                await activePubSub.publishGroupMessageCreated({
                  recipientUserIds,
                  message: {
                    id: message.id,
                    groupId: message.groupId,
                    groupName,
                    from: message.senderId,
                    name: senderName,
                    content: message.content,
                    createdAt: message.createdAt,
                  },
                });
              } catch (pubErr) {
                logger.error(
                  { err: pubErr.message, messageId: message.id, groupId: message.groupId },
                  'Failed to publish group_message_created to Pub/Sub'
                );
              }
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

  const closeGatewayInstance = async (gracePeriodMs = 2000) => {
    isInstanceShuttingDown = true;
    if (isPrimary) {
      isShuttingDown = true;
    }
    logger.info('Closing WebSocket gateway and active connections...');

    const activeSockets = cm.getAllConnections();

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
    cm.clear();

    // 5. Close underlying WebSocket server
    await new Promise((resolve) => {
      localWss.close(() => resolve());
    });

    if (server && upgradeHandler) {
      server.removeListener('upgrade', upgradeHandler);
    }

    if (isPrimary) {
      currentCloseGateway = null;
      currentPubSub = null;
      wss = null;
      currentServer = null;
      currentUpgradeHandler = null;
    }

    logger.info('WebSocket gateway shutdown complete');
  };

  localWss.closeGateway = closeGatewayInstance;
  if (isPrimary) {
    currentCloseGateway = closeGatewayInstance;
  }

  return localWss;
}

/**
 * Gracefully shuts down the current/default WebSocket gateway.
 *
 * @param {number} [gracePeriodMs=2000] - Grace period before forcefully terminating sockets
 * @returns {Promise<void>}
 */
export async function closeWebSocketGateway(gracePeriodMs = 2000) {
  if (currentCloseGateway) {
    await currentCloseGateway(gracePeriodMs);
  } else {
    connectionManager.clear();
  }
}
