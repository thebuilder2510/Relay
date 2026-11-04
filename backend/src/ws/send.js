import { WebSocket } from 'ws';
import { logger } from '../core/utils/logger.js';

/**
 * Safely sends a frame over a WebSocket, handling socket readyState, synchronous exceptions,
 * and asynchronous delivery errors without throwing.
 *
 * @param {import('ws').WebSocket} ws
 * @param {string} frameString - Serialized frame
 * @returns {boolean} True if write was initiated; false otherwise
 */
export function sendWsSafe(ws, frameString) {
  if (!ws || ws.readyState !== WebSocket.OPEN) {
    return false;
  }
  try {
    ws.send(frameString, (err) => {
      if (err) {
        logger.warn({ err: err.message, connectionId: ws.id }, 'Async WebSocket send error');
      }
    });
    return true;
  } catch (err) {
    logger.warn({ err: err.message, connectionId: ws.id }, 'Sync WebSocket send error');
    return false;
  }
}
