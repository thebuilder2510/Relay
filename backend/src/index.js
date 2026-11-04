import http from 'http';
import { app } from './app.js';
import { env } from './config/env.js';
import { pool } from './config/db.js';
import { redis } from './config/redis.js';
import { logger } from './core/utils/logger.js';
import { createWebSocketGateway, closeWebSocketGateway } from './ws/gateway.js';

const server = http.createServer(app);

// Mount the WebSocket gateway on the shared HTTP server
createWebSocketGateway({ server });

let isShuttingDown = false;

async function startServer() {
  try {
    // Proactively connect to Redis
    await redis.connect().catch((err) => {
      logger.warn({ err: err.message }, 'Initial Redis connection attempt failed (will retry)');
    });

    server.listen(env.PORT, () => {
      logger.info(
        { port: env.PORT, env: env.NODE_ENV, trustProxy: env.TRUST_PROXY },
        'Relay V1 backend server started successfully'
      );
    });
  } catch (err) {
    logger.error({ err: err.message }, 'Failed to start server');
    process.exit(1);
  }
}

async function shutdown(signal) {
  if (isShuttingDown) return;
  isShuttingDown = true;

  logger.info({ signal }, 'Graceful shutdown signal received. Initiating cleanup...');

  // 10-second watchdog: forces immediate failure exit if cleanup hangs
  const watchdog = setTimeout(() => {
    logger.error('Shutdown watchdog timer expired (10s), forcing termination');
    process.exit(1);
  }, 10000);
  watchdog.unref();

  try {
    // 1. Close WebSocket gateway, terminate connections, and stop new upgrades
    await closeWebSocketGateway();
    logger.info('WebSocket gateway closed');

    // 2. Stop accepting new HTTP connections and drain in-flight requests
    await new Promise((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()));
    });
    logger.info('HTTP server closed');

    // 2. Drain and close PostgreSQL connection pool
    await pool.end();
    logger.info('PostgreSQL connection pool closed');

    // 3. Disconnect Redis client
    await redis.quit();
    logger.info('Redis client closed');

    clearTimeout(watchdog);
    logger.info('Graceful shutdown completed successfully');
    process.exit(0);
  } catch (err) {
    clearTimeout(watchdog);
    logger.error({ err: err.message }, 'Error during graceful shutdown, terminating with failure');
    process.exit(1);
  }
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

startServer();

export { server };
