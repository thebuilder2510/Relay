import http from 'http';
import { app } from './app.js';
import { env } from './config/env.js';
import { pool } from './config/db.js';
import { redis } from './config/redis.js';
import { logger } from './core/utils/logger.js';
import { configureApp } from './bootstrap.js';

export const server = http.createServer(app);

// Initialize shared production composition root
export const { membershipCache, pubsub, groupsService, gateway, presenceSweeper } = configureApp({
  app,
  server,
});

let shutdownPromise = null;

/**
 * Factory for creating the graceful shutdown orchestration function.
 * Enables integration testing of the shutdown pipeline with instrumented dependencies.
 *
 * @param {Object} [deps={}]
 * @param {import('http').Server} [deps.server]
 * @param {Object} [deps.gateway]
 * @param {Object} [deps.presenceSweeper]
 * @param {Object} [deps.pubsub]
 * @param {import('pg').Pool} [deps.pool]
 * @param {import('ioredis').Redis} [deps.redis]
 * @param {Object} [deps.logger]
 * @returns {(signal?: string) => Promise<void>}
 */
export function createShutdownHandler(deps = {}) {
  let shutdownPromise = null;

  return async function shutdown(signal = 'SIGTERM') {
    if (shutdownPromise) {
      return shutdownPromise;
    }

    shutdownPromise = (async () => {
      const activeLogger = deps.logger || logger;
      activeLogger.info({ signal }, 'Graceful shutdown signal received. Initiating cleanup...');

      // 10-second watchdog: forces immediate failure exit if cleanup hangs
      const watchdog = setTimeout(() => {
        activeLogger.error('Shutdown watchdog timer expired (10s), forcing termination');
        if (process.env.NODE_ENV !== 'test') {
          process.exit(signal === 'STARTUP_FAILURE' ? 1 : 0);
        }
      }, 10000);
      watchdog.unref();

      try {
        const currentServer = deps.server !== undefined ? deps.server : server;
        const currentGateway = deps.gateway !== undefined ? deps.gateway : gateway;
        const currentPresenceSweeper = deps.presenceSweeper !== undefined ? deps.presenceSweeper : presenceSweeper;
        const currentPubsub = deps.pubsub !== undefined ? deps.pubsub : pubsub;
        const currentPool = deps.pool !== undefined ? deps.pool : pool;
        const currentRedis = deps.redis !== undefined ? deps.redis : redis;

        // 1. Stop accepting new HTTP connections immediately and drain in-flight requests
        if (currentServer && currentServer.listening) {
          try {
            await new Promise((resolve, reject) => {
              currentServer.close((err) => (err ? reject(err) : resolve()));
            });
            activeLogger.info('HTTP server closed');
          } catch (err) {
            activeLogger.warn({ err: err.message }, 'Error closing HTTP server (ignored)');
          }
        }

        // 2. Close WebSocket gateway, terminate connections, and remove upgrade listener
        try {
          if (currentGateway && currentGateway.closeGateway) {
            await currentGateway.closeGateway();
          }
          activeLogger.info('WebSocket gateway closed');
        } catch (err) {
          activeLogger.warn({ err: err.message }, 'Error closing WebSocket gateway (ignored)');
        }

        // 3. Stop background presence sweeper
        try {
          if (currentPresenceSweeper) {
            await currentPresenceSweeper.stop();
          }
          activeLogger.info('Presence sweeper stopped');
        } catch (err) {
          activeLogger.warn({ err: err.message }, 'Error stopping presence sweeper (ignored)');
        }

        // 4. Close Pub/Sub subscriber (unsubscribes and quits dedicated subscriber client)
        try {
          if (currentPubsub) {
            await currentPubsub.close();
          }
          activeLogger.info('Pub/Sub subscriber closed');
        } catch (err) {
          activeLogger.warn({ err: err.message }, 'Error closing Pub/Sub subscriber (ignored)');
        }

        // 5. Drain and close PostgreSQL connection pool (only if not already ended)
        if (currentPool && !currentPool.ended) {
          try {
            await currentPool.end();
            activeLogger.info('PostgreSQL connection pool closed');
          } catch (err) {
            activeLogger.warn({ err: err.message }, 'Error closing PostgreSQL pool (ignored)');
          }
        }

        // 6. Disconnect Redis publisher client (only if not already closed/ended)
        if (currentRedis && currentRedis.status !== 'end') {
          try {
            await currentRedis.quit();
            activeLogger.info('Redis publisher client closed');
          } catch (err) {
            activeLogger.warn({ err: err.message }, 'Error closing Redis publisher (ignored)');
          }
        }

        clearTimeout(watchdog);
        activeLogger.info('Graceful shutdown completed successfully');

        if (process.env.NODE_ENV !== 'test') {
          process.exit(signal === 'STARTUP_FAILURE' ? 1 : 0);
        }
      } catch (err) {
        clearTimeout(watchdog);
        activeLogger.error({ err: err.message }, 'Error during graceful shutdown');
        if (process.env.NODE_ENV !== 'test') {
          process.exit(1);
        }
        throw err;
      }
    })();

    return shutdownPromise;
  };
}

export const shutdown = createShutdownHandler();

async function startServer() {
  try {
    // 1. Proactively connect to Redis publisher
    await redis.connect().catch((err) => {
      logger.warn({ err: err.message }, 'Initial Redis publisher connection attempt failed (will retry)');
    });

    // 2. Pub/Sub initialization: connect dedicated subscriber and confirm subscriptions
    // Startup must connect and subscribe successfully before server.listen()
    // Subscription initialization failure prevents server from accepting traffic (fail-closed)
    await pubsub.start();

    // 3. Start background presence sweeper
    if (presenceSweeper) {
      presenceSweeper.start();
    }

    // 4. Start listening for HTTP and WebSocket traffic
    server.listen(env.PORT, () => {
      logger.info(
        { port: env.PORT, env: env.NODE_ENV, trustProxy: env.TRUST_PROXY },
        'Relay V1 backend server started successfully'
      );
    });
  } catch (err) {
    logger.error({ err: err.message }, 'Failed to start server during initialization; initiating cleanup');
    await shutdown('STARTUP_FAILURE');
  }
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

if (process.env.NODE_ENV !== 'test') {
  startServer();
}
