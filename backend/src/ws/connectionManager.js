import { logger } from '../core/utils/logger.js';

class ConnectionManager {
  constructor() {
    /** @type {Map<string, Set<import('ws').WebSocket>>} */
    this.connectionsByUserId = new Map();
    /** @type {Map<string, Set<import('ws').WebSocket>>} */
    this.connectionsByIp = new Map();
  }

  /**
   * Register an upgraded and authenticated WebSocket.
   *
   * @param {import('ws').WebSocket} ws
   */
  register(ws) {
    const { userId, clientIp, id: connectionId } = ws;

    if (!userId || !clientIp) {
      logger.warn({ connectionId }, 'Attempted to register socket missing userId or clientIp');
      return;
    }

    // Register under userId
    if (!this.connectionsByUserId.has(userId)) {
      this.connectionsByUserId.set(userId, new Set());
    }
    this.connectionsByUserId.get(userId).add(ws);

    // Register under clientIp
    if (!this.connectionsByIp.has(clientIp)) {
      this.connectionsByIp.set(clientIp, new Set());
    }
    this.connectionsByIp.get(clientIp).add(ws);

    logger.debug(
      { connectionId, userId, clientIp },
      'Registered local WebSocket connection'
    );
  }

  /**
   * Idempotently unregister a WebSocket connection.
   *
   * @param {import('ws').WebSocket} ws
   */
  unregister(ws) {
    const { userId, clientIp, id: connectionId } = ws;

    if (userId && this.connectionsByUserId.has(userId)) {
      const userSockets = this.connectionsByUserId.get(userId);
      userSockets.delete(ws);
      if (userSockets.size === 0) {
        this.connectionsByUserId.delete(userId);
      }
    }

    if (clientIp && this.connectionsByIp.has(clientIp)) {
      const ipSockets = this.connectionsByIp.get(clientIp);
      ipSockets.delete(ws);
      if (ipSockets.size === 0) {
        this.connectionsByIp.delete(clientIp);
      }
    }

    logger.debug(
      { connectionId, userId, clientIp },
      'Unregistered local WebSocket connection'
    );
  }

  /**
   * Get the number of active local connections for a user.
   *
   * @param {string} userId
   * @returns {number}
   */
  getUserConnectionCount(userId) {
    return this.connectionsByUserId.get(userId)?.size || 0;
  }

  /**
   * Returns an array of active local WebSockets for a user.
   *
   * @param {string} userId
   * @returns {Array<import('ws').WebSocket>}
   */
  getUserConnections(userId) {
    const sockets = this.connectionsByUserId.get(userId);
    return sockets ? Array.from(sockets) : [];
  }

  /**
   * Get the number of active local connections for an IP.
   *
   * @param {string} ip
   * @returns {number}
   */
  getIpConnectionCount(ip) {
    return this.connectionsByIp.get(ip)?.size || 0;
  }

  /**
   * Returns a list of all currently active local WebSockets.
   *
   * @returns {Array<import('ws').WebSocket>}
   */
  getAllConnections() {
    const all = [];
    for (const sockets of this.connectionsByUserId.values()) {
      for (const ws of sockets) {
        all.push(ws);
      }
    }
    return all;
  }

  /**
   * Clears all local connection maps.
   */
  clear() {
    this.connectionsByUserId.clear();
    this.connectionsByIp.clear();
  }
}

const connectionManager = new ConnectionManager();

export { ConnectionManager, connectionManager };
