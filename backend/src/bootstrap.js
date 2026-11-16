import { groupsRepository as defaultGroupsRepository } from './modules/groups/repository.js';
import { createMembershipCache } from './modules/groups/membershipCache.js';
import { createGroupsService } from './modules/groups/service.js';
import { createPubSub } from './ws/pubsub.js';
import { createWebSocketGateway } from './ws/gateway.js';
import { connectionManager as defaultCm } from './ws/connectionManager.js';
import { presenceService as defaultPresenceService } from './modules/presence/service.js';
import { createPresenceSweeper } from './modules/presence/sweeper.js';
import { redis, redisSubscriber } from './config/redis.js';
import { pool } from './config/db.js';

/**
 * Shared composition root factory for Relay V1.
 * Wires the single membershipCache instance into pubsub, groupsService, and the WebSocket gateway.
 * Used identically by production startup (index.js) and smoke tests (smoke.js).
 *
 * @param {Object} options
 * @param {import('express').Application} options.app - Express application instance
 * @param {import('http').Server} options.server - Node HTTP server instance
 * @param {import('ioredis').Redis} [options.publisher=redis] - Redis publisher client
 * @param {import('ioredis').Redis} [options.subscriber=redisSubscriber] - Dedicated Redis subscriber client
 * @param {import('pg').Pool} [options.dbPool=pool] - PostgreSQL pool instance
 * @param {Object} [options.groupsRepository=defaultGroupsRepository] - Groups repository instance
 * @param {Object} [options.connectionManager=defaultCm] - ConnectionManager instance
 * @param {Object} [options.membershipCache] - Process-bounded MembershipCache instance
 * @returns {{ membershipCache: Object, pubsub: Object, groupsService: Object, groupsRepository: Object, gateway: import('ws').WebSocketServer }}
 */
export function configureApp({
  app,
  server,
  publisher = redis,
  subscriber = redisSubscriber,
  dbPool = pool,
  groupsRepository = defaultGroupsRepository,
  connectionManager = defaultCm,
  membershipCache = createMembershipCache(),
  presenceService = defaultPresenceService,
} = {}) {
  if (!app) {
    throw new Error('configureApp requires an Express app instance');
  }
  if (!server) {
    throw new Error('configureApp requires an HTTP server instance');
  }

  // 1. Create Pub/Sub manager with injected cache
  const pubsub = createPubSub({
    publisher,
    subscriber,
    connectionManager,
    membershipCache,
  });

  // 2. Create groups service with exact same cache and pubsub instances
  const groupsService = createGroupsService({
    pool: dbPool,
    groupsRepository,
    membershipCache,
    pubsub,
  });

  // 3. Register groupsService and membershipCache on Express app
  app.set('groupsService', groupsService);
  app.set('membershipCache', membershipCache);

  // 4. Mount WebSocket gateway with exact same instances
  const gateway = createWebSocketGateway({
    server,
    pubsub,
    connectionManager,
    membershipCache,
    groupsService,
    presenceService,
  });

  // 5. Create background presence sweeper
  const presenceSweeper = createPresenceSweeper({
    presenceService,
    pubsub,
    redis: publisher,
  });

  return {
    membershipCache,
    pubsub,
    groupsService,
    groupsRepository,
    gateway,
    presenceService,
    presenceSweeper,
  };
}
