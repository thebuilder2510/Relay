import http from 'http';
import { app } from './app.js';
import { env } from './config/env.js';
import { pool } from './config/db.js';
import { redis } from './config/redis.js';
import { logger } from './core/utils/logger.js';
import { configureApp } from './bootstrap.js';

export const server = http.createServer(app);

// Initialize shared production composition root
export const { membershipCache, pubsub, groupsService, gateway } = configureApp({
  app,
  server,
});

let shutdownPromise = null;

export async function shutdown(signal = 'SIGTERM') {
  if (shutdownPromise) {
    return shutdownPromise;
  }

  shutdownPromise = (async () => {
    logger.info({ signal }, 'Graceful shutdown signal received. Initiating cleanup...');

    // 10-second watchdog: forces immediate failure exit if cleanup hangs
    const watchdog = setTimeout(() => {
      logger.error('Shutdown watchdog timer expired (10s), forcing termination');
      if (process.env.NODE_ENV !== 'test') {
        process.exit(signal === 'STARTUP_FAILURE' ? 1 : 0);
      }
    }, 10000);
    watchdog.unref();

    try {
      // 1. Stop accepting new HTTP connections immediately and drain in-flight requests
      if (server && server.listening) {
        try {
          await new Promise((resolve, reject) => {
            server.close((err) => (err ? reject(err) : resolve()));
          });
          logger.info('HTTP server closed');
        } catch (err) {
          logger.warn({ err: err.message }, 'Error closing HTTP server (ignored)');
        }
      }

      // 2. Close WebSocket gateway, terminate connections, and remove upgrade listener
      try {
        if (gateway && gateway.closeGateway) {
          await gateway.closeGateway();
        }
        logger.info('WebSocket gateway closed');
      } catch (err) {
        logger.warn({ err: err.message }, 'Error closing WebSocket gateway (ignored)');
      }

      // 3. Close Pub/Sub subscriber (unsubscribes and quits dedicated subscriber client)
      try {
        if (pubsub) {
          await pubsub.close();
        }
        logger.info('Pub/Sub subscriber closed');
      } catch (err) {
        logger.warn({ err: err.message }, 'Error closing Pub/Sub subscriber (ignored)');
      }

      // 4. Drain and close PostgreSQL connection pool (only if not already ended)
      if (pool && !pool.ended) {
        try {
          await pool.end();
          logger.info('PostgreSQL connection pool closed');
        } catch (err) {
          logger.warn({ err: err.message }, 'Error closing PostgreSQL pool (ignored)');
        }
      }

      // 5. Disconnect Redis publisher client (only if not already closed/ended)
      if (redis && redis.status !== 'end') {
        try {
          await redis.quit();
          logger.info('Redis publisher client closed');
        } catch (err) {
          logger.warn({ err: err.message }, 'Error closing Redis publisher (ignored)');
        }
      }

      clearTimeout(watchdog);
      logger.info('Graceful shutdown completed successfully');

      if (process.env.NODE_ENV !== 'test') {
        process.exit(signal === 'STARTUP_FAILURE' ? 1 : 0);
      }
    } catch (err) {
      clearTimeout(watchdog);
      logger.error({ err: err.message }, 'Error during graceful shutdown');
      if (process.env.NODE_ENV !== 'test') {
        process.exit(1);
      }
      throw err;
    }
  })();

  return shutdownPromise;
}

async function startServer() {
  try {
    // 1. Proactively connect to Redis publisher
    await redis.connect().catch((err) => {
      logger.warn({ err: err.message }, 'Initial Redis publisher connection attempt failed (will retry)');
    });

    // 2. Pub/Sub initialization: connect dedicated subscriber and confirm both subscriptions
    // Startup must connect and subscribe successfully before server.listen()
    // Subscription initialization failure prevents server from accepting traffic (fail-closed)
    await pubsub.start();

    // 3. Start listening for HTTP and WebSocket traffic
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
