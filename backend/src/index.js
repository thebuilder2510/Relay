import http from 'http';
import { app } from './app.js';
import { env } from './config/env.js';
import { pool } from './config/db.js';
import { redis, redisSubscriber } from './config/redis.js';
import { logger } from './core/utils/logger.js';
import { createWebSocketGateway, closeWebSocketGateway } from './ws/gateway.js';
import { createPubSub } from './ws/pubsub.js';
import { connectionManager } from './ws/connectionManager.js';

const server = http.createServer(app);

// Pub/Sub manager for distributed messaging
const pubsub = createPubSub({
  publisher: redis,
  subscriber: redisSubscriber,
  connectionManager,
});

// Mount the WebSocket gateway on the shared HTTP server
createWebSocketGateway({ server, pubsub });

let isShuttingDown = false;

async function startServer() {
  try {
    // 1. Proactively connect to Redis publisher
    await redis.connect().catch((err) => {
      logger.warn({ err: err.message }, 'Initial Redis publisher connection attempt failed (will retry)');
    });

    // 2. Pub/Sub initialization: connect dedicated subscriber and subscribe to relay:pubsub:messages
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

    // 2. Close Pub/Sub subscriber (unsubscribes and quits dedicated subscriber client)
    await pubsub.close();
    logger.info('Pub/Sub subscriber closed');

    // 3. Stop accepting new HTTP connections and drain in-flight requests
    await new Promise((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()));
    });
    logger.info('HTTP server closed');

    // 4. Drain and close PostgreSQL connection pool
    await pool.end();
    logger.info('PostgreSQL connection pool closed');

    // 5. Disconnect Redis publisher client
    await redis.quit();
    logger.info('Redis publisher client closed');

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

export { server, pubsub };
