import { env } from '../../config/env.js';

export const PRESENCE_USER_CONNS_KEY_PREFIX = 'relay:presence:user:';
export const PRESENCE_CONN_COMPANION_KEY_PREFIX = 'relay:presence:connection:';
export const PRESENCE_ACTIVE_USERS_KEY = 'relay:presence:active_users';

export const PRESENCE_HEARTBEAT_INTERVAL_MS = env.PRESENCE_HEARTBEAT_INTERVAL_MS || 25000;
export const PRESENCE_LEASE_TTL_SECONDS = env.PRESENCE_LEASE_TTL_SECONDS || 75;
export const PRESENCE_TERMINATION_DEADLINE_MS = 60000;
export const PRESENCE_SWEEP_INTERVAL_MS = env.PRESENCE_SWEEP_INTERVAL_MS || 15000;
export const PRESENCE_COMPANION_SAFETY_BUFFER_SECONDS = 15;

/**
 * Returns the Redis key for a user's active connection sorted set.
 *
 * @param {string} userId - UUID
 * @returns {string}
 */
export function getUserConnsKey(userId) {
  return `${PRESENCE_USER_CONNS_KEY_PREFIX}${userId}:connections`;
}

/**
 * Returns the Redis companion key for a connection ID.
 *
 * @param {string} connectionId - UUID
 * @returns {string}
 */
export function getConnKey(connectionId) {
  return `${PRESENCE_CONN_COMPANION_KEY_PREFIX}${connectionId}`;
}
