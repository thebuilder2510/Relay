import { presenceRepository } from './repository.js';
import { logger } from '../../core/utils/logger.js';

export class PresenceService {
  constructor(repository = presenceRepository) {
    this.repository = repository;
  }

  /**
   * Creates or coalesces a connection lease for a user.
   *
   * @param {string} userId - User UUID
   * @param {string} connectionId - Connection UUID
   * @param {Object} [options={}] - Additional options or client
   * @returns {Promise<{operationPerformed: number, userOnline: boolean, status: string, effectiveExpiry: number, transition: boolean}>}
   */
  async createLease(userId, connectionId, options = {}) {
    if (!userId || typeof userId !== 'string') {
      throw new Error('createLease requires a valid userId string');
    }
    if (!connectionId || typeof connectionId !== 'string') {
      throw new Error('createLease requires a valid connectionId string');
    }

    const res = await this.repository.createLease({
      userId,
      connectionId,
      ...options,
    });

    logger.debug(
      { userId, connectionId, status: res.status, transition: res.transition },
      'Presence lease created'
    );
    return res;
  }

  /**
   * Refreshes a valid connection lease.
   *
   * @param {string} userId - User UUID
   * @param {string} connectionId - Connection UUID
   * @param {Object} [options={}] - Additional options or client
   * @returns {Promise<{operationPerformed: number, userOnline: boolean, status: string, effectiveExpiry: number, transition: boolean}>}
   */
  async refreshLease(userId, connectionId, options = {}) {
    if (!userId || typeof userId !== 'string') {
      throw new Error('refreshLease requires a valid userId string');
    }
    if (!connectionId || typeof connectionId !== 'string') {
      throw new Error('refreshLease requires a valid connectionId string');
    }

    const res = await this.repository.refreshLease({
      userId,
      connectionId,
      ...options,
    });

    logger.debug(
      { userId, connectionId, status: res.status, userOnline: res.userOnline },
      'Presence lease refreshed'
    );
    return res;
  }

  /**
   * Safely removes a connection lease.
   *
   * @param {string} userId - User UUID
   * @param {string} connectionId - Connection UUID
   * @param {Object} [options={}] - Additional options or client
   * @returns {Promise<{operationPerformed: number, userOnline: boolean, status: string, effectiveExpiry: number, transition: boolean}>}
   */
  async removeLease(userId, connectionId, options = {}) {
    if (!userId || typeof userId !== 'string') {
      throw new Error('removeLease requires a valid userId string');
    }
    if (!connectionId || typeof connectionId !== 'string') {
      throw new Error('removeLease requires a valid connectionId string');
    }

    const res = await this.repository.removeLease({
      userId,
      connectionId,
      ...options,
    });

    logger.debug(
      { userId, connectionId, status: res.status, transition: res.transition },
      'Presence lease removed'
    );
    return res;
  }

  /**
   * Cleans up expired connection records for a candidate user.
   *
   * @param {string} userId - User UUID
   * @param {Object} [options={}] - Additional options or client
   * @returns {Promise<{operationPerformed: number, userOnline: boolean, status: string, effectiveExpiry: number, transition: boolean}>}
   */
  async sweepUser(userId, options = {}) {
    if (!userId || typeof userId !== 'string') {
      throw new Error('sweepUser requires a valid userId string');
    }

    const res = await this.repository.sweepUser({
      userId,
      ...options,
    });

    logger.debug(
      { userId, status: res.status, userOnline: res.userOnline },
      'Presence sweep performed'
    );
    return res;
  }

  /**
   * Checks whether a user currently has at least one valid unexpired connection lease.
   *
   * @param {string} userId - User UUID
   * @param {Object} [options={}]
   * @returns {Promise<boolean>}
   */
  async isUserOnline(userId, options = {}) {
    const count = await this.repository.countValidConnections({ userId, ...options });
    return count > 0;
  }

  /**
   * Returns the count of valid unexpired connections for a user.
   *
   * @param {string} userId - User UUID
   * @param {Object} [options={}]
   * @returns {Promise<number>}
   */
  async getUserConnectionCount(userId, options = {}) {
    return await this.repository.countValidConnections({ userId, ...options });
  }

  /**
   * Reads active users from the discovery index.
   *
   * @param {Object} [options={}]
   * @returns {Promise<string[]>}
   */
  async getActiveUsers(options = {}) {
    return await this.repository.getActiveUsers(options);
  }

  /**
   * Retrieves an online user snapshot.
   *
   * @param {Object} [options={}]
   * @param {number} [options.limit]
   * @returns {Promise<{users: string[], isTruncated: boolean}>}
   */
  async getOnlineSnapshot(options = {}) {
    return await this.repository.getOnlineSnapshot(options);
  }
}

export const presenceService = new PresenceService();
