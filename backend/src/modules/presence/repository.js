import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import crypto from 'node:crypto';
import { redis } from '../../config/redis.js';
import { logger } from '../../core/utils/logger.js';
import {
  getUserConnsKey,
  getConnKey,
  PRESENCE_ACTIVE_USERS_KEY,
  PRESENCE_CONN_COMPANION_KEY_PREFIX,
  PRESENCE_LEASE_TTL_SECONDS,
  PRESENCE_COMPANION_SAFETY_BUFFER_SECONDS,
  PRESENCE_MAX_SNAPSHOT_USERS,
} from './constants.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

function loadScript(name) {
  const filePath = path.resolve(__dirname, `lua/${name}.lua`);
  return fs.readFileSync(filePath, 'utf8');
}

const scripts = {
  createLease: loadScript('createLease'),
  refreshLease: loadScript('refreshLease'),
  removeLease: loadScript('removeLease'),
  sweepUser: loadScript('sweepUser'),
};

const shaCache = new Map();

function getScriptSha(name) {
  if (!shaCache.has(name)) {
    const hash = crypto.createHash('sha1').update(scripts[name]).digest('hex');
    shaCache.set(name, hash);
  }
  return shaCache.get(name);
}

/**
 * Executes a Lua script using EVALSHA with automatic NOSCRIPT fallback to EVAL.
 *
 * @param {import('ioredis').Redis} client
 * @param {string} scriptName
 * @param {number} numKeys
 * @param {Array<string|number>} keysAndArgs
 * @returns {Promise<any>}
 */
async function runLua(client, scriptName, numKeys, keysAndArgs) {
  if (client.status !== 'ready' && client.status !== 'connecting') {
    await client.connect().catch(() => {});
  }
  const sha = getScriptSha(scriptName);
  const scriptContent = scripts[scriptName];

  try {
    return await client.evalsha(sha, numKeys, ...keysAndArgs);
  } catch (err) {
    if (err.message && err.message.includes('NOSCRIPT')) {
      logger.debug({ script: scriptName }, 'NOSCRIPT detected; falling back to EVAL');
      return await client.eval(scriptContent, numKeys, ...keysAndArgs);
    }
    throw err;
  }
}

function parseTuple([opPerf, userOnline, status, effectiveExpiry, transition]) {
  return {
    operationPerformed: Number(opPerf),
    userOnline: Number(userOnline) === 1,
    status: String(status),
    effectiveExpiry: Number(effectiveExpiry),
    transition: Number(transition) === 1,
  };
}

export const presenceRepository = {
  /**
   * Atomically creates or coalesces a connection lease.
   */
  async createLease({
    client = redis,
    userId,
    connectionId,
    leaseTtlSeconds = PRESENCE_LEASE_TTL_SECONDS,
    companionBufferSeconds = PRESENCE_COMPANION_SAFETY_BUFFER_SECONDS,
  }) {
    const userConnsKey = getUserConnsKey(userId);
    const connKey = getConnKey(connectionId);
    const activeUsersKey = PRESENCE_ACTIVE_USERS_KEY;

    const raw = await runLua(client, 'createLease', 3, [
      userConnsKey,
      connKey,
      activeUsersKey,
      userId,
      connectionId,
      leaseTtlSeconds,
      companionBufferSeconds,
    ]);

    return parseTuple(raw);
  },

  /**
   * Atomically refreshes a valid connection lease.
   */
  async refreshLease({
    client = redis,
    userId,
    connectionId,
    leaseTtlSeconds = PRESENCE_LEASE_TTL_SECONDS,
    companionBufferSeconds = PRESENCE_COMPANION_SAFETY_BUFFER_SECONDS,
  }) {
    const userConnsKey = getUserConnsKey(userId);
    const connKey = getConnKey(connectionId);
    const activeUsersKey = PRESENCE_ACTIVE_USERS_KEY;

    const raw = await runLua(client, 'refreshLease', 3, [
      userConnsKey,
      connKey,
      activeUsersKey,
      userId,
      connectionId,
      leaseTtlSeconds,
      companionBufferSeconds,
    ]);

    return parseTuple(raw);
  },

  /**
   * Atomically removes a connection lease.
   */
  async removeLease({
    client = redis,
    userId,
    connectionId,
    leaseTtlSeconds = PRESENCE_LEASE_TTL_SECONDS,
    companionBufferSeconds = PRESENCE_COMPANION_SAFETY_BUFFER_SECONDS,
  }) {
    const userConnsKey = getUserConnsKey(userId);
    const connKey = getConnKey(connectionId);
    const activeUsersKey = PRESENCE_ACTIVE_USERS_KEY;

    const raw = await runLua(client, 'removeLease', 3, [
      userConnsKey,
      connKey,
      activeUsersKey,
      userId,
      connectionId,
      leaseTtlSeconds,
      companionBufferSeconds,
    ]);

    return parseTuple(raw);
  },

  /**
   * Cleans up expired connection records for a candidate user.
   */
  async sweepUser({
    client = redis,
    userId,
    connKeyPrefix = PRESENCE_CONN_COMPANION_KEY_PREFIX,
    leaseTtlSeconds = PRESENCE_LEASE_TTL_SECONDS,
    companionBufferSeconds = PRESENCE_COMPANION_SAFETY_BUFFER_SECONDS,
  }) {
    const userConnsKey = getUserConnsKey(userId);
    const activeUsersKey = PRESENCE_ACTIVE_USERS_KEY;

    const raw = await runLua(client, 'sweepUser', 2, [
      userConnsKey,
      activeUsersKey,
      userId,
      connKeyPrefix,
      leaseTtlSeconds,
      companionBufferSeconds,
    ]);

    return parseTuple(raw);
  },

  /**
   * Query: counts unexpired connection leases in user's sorted set.
   */
  async countValidConnections({ client = redis, userId }) {
    const timeRes = await client.time();
    const nowMs = Number(timeRes[0]) * 1000 + Math.floor(Number(timeRes[1]) / 1000);
    const userConnsKey = getUserConnsKey(userId);
    return await client.zcount(userConnsKey, `(${nowMs}`, '+inf');
  },

  /**
   * Query: reads the user's score in active_users index.
   */
  async getActiveUserScore({ client = redis, userId }) {
    const score = await client.zscore(PRESENCE_ACTIVE_USERS_KEY, userId);
    return score !== null ? Number(score) : null;
  },

  /**
   * Query: retrieves active users expiring up to maxScore (or all).
   */
  async getActiveUsers({ client = redis, minScore = '-inf', maxScore = '+inf', offset = 0, limit = 100 } = {}) {
    return await client.zrangebyscore(PRESENCE_ACTIVE_USERS_KEY, minScore, maxScore, 'LIMIT', offset, limit);
  },

  /**
   * Retrieves online user snapshot from active_users index.
   * Reads unexpired users (score > nowMs) up to limit + 1.
   *
   * @param {Object} [options={}]
   * @param {import('ioredis').Redis} [options.client=redis]
   * @param {number} [options.limit=PRESENCE_MAX_SNAPSHOT_USERS]
   * @returns {Promise<{users: string[], isTruncated: boolean}>}
   */
  async getOnlineSnapshot({ client = redis, limit = PRESENCE_MAX_SNAPSHOT_USERS } = {}) {
    const timeRes = await client.time();
    const nowMs = Number(timeRes[0]) * 1000 + Math.floor(Number(timeRes[1]) / 1000);
    const rawUsers = await client.zrangebyscore(
      PRESENCE_ACTIVE_USERS_KEY,
      `(${nowMs}`,
      '+inf',
      'LIMIT',
      0,
      limit + 1
    );

    const isTruncated = rawUsers.length > limit;
    const users = isTruncated ? rawUsers.slice(0, limit) : rawUsers;
    return { users, isTruncated };
  },
};
