import React, { createContext, useState, useEffect, useRef, useCallback } from 'react';
import { useAuth } from '../hooks/useAuth';

export const WebSocketContext = createContext(null);

/**
 * WebSocketProvider
 *
 * Manages the native WebSocket lifecycle for direct messaging.
 * - Authenticated connection to /ws using browser session cookie.
 * - Request-Response correlation with unique requestIds for send_message.
 * - Global event dispatch for inbound frames (receive_message, ack, error).
 * - Immediate rejection with NOT_CONNECTED if transmission is attempted while closed.
 * - Immediate cleanup of all pending requests on socket drop with DISCONNECTED.
 * - Strict FE-006 boundary: No automatic reconnect backoff loop; no offline message queue.
 */
export function WebSocketProvider({ children }) {
  const { user } = useAuth();
  const currentUserId = user?.id;

  const [connectionStatus, setConnectionStatus] = useState('disconnected'); // 'connecting' | 'connected' | 'disconnected'
  const wsRef = useRef(null);
  const pendingRequests = useRef(new Map());
  const subscribersRef = useRef(new Map());

  // Helper to reject all in-flight correlated requests
  const cleanupPendingRequests = useCallback((reason = 'Connection closed before server acknowledged message') => {
    for (const [requestId, entry] of pendingRequests.current.entries()) {
      clearTimeout(entry.timeoutId);
      entry.reject({ code: 'DISCONNECTED', message: reason });
    }
    pendingRequests.current.clear();
  }, []);

  // Helper to dispatch inbound frames to registered listeners
  const dispatchToSubscribers = useCallback((type, payload, requestId) => {
    const listeners = subscribersRef.current.get(type);
    if (listeners && listeners.size > 0) {
      for (const callback of listeners) {
        try {
          callback(payload, requestId);
        } catch (err) {
          console.error(`Error in WebSocket subscriber for [${type}]:`, err);
        }
      }
    }
  }, []);

  // Connects or closes native WebSocket based on authentication
  const connect = useCallback(() => {
    if (!currentUserId) return;

    if (wsRef.current && (wsRef.current.readyState === WebSocket.OPEN || wsRef.current.readyState === WebSocket.CONNECTING)) {
      return;
    }

    setConnectionStatus('connecting');

    const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const wsUrl = `${protocol}//${window.location.host}/ws`;

    const ws = new WebSocket(wsUrl);
    wsRef.current = ws;

    ws.onopen = () => {
      setConnectionStatus('connected');
    };

    ws.onmessage = (event) => {
      try {
        const data = JSON.parse(event.data);
        if (!data || typeof data !== 'object') return;

        const { type, requestId, payload } = data;

        // Correlate ACKs for pending requests
        if (type === 'ack' && requestId) {
          const entry = pendingRequests.current.get(requestId);
          if (entry) {
            clearTimeout(entry.timeoutId);
            pendingRequests.current.delete(requestId);
            entry.resolve(payload);
          }
        } else if (type === 'error' && requestId) {
          const entry = pendingRequests.current.get(requestId);
          if (entry) {
            clearTimeout(entry.timeoutId);
            pendingRequests.current.delete(requestId);
            entry.reject({
              code: payload?.code || 'INTERNAL_ERROR',
              message: payload?.message || 'WebSocket request rejected by server',
            });
          }
        }

        // Broadcast to all event subscribers (e.g. receive_message)
        dispatchToSubscribers(type, payload, requestId);
      } catch (err) {
        // Discard unparseable frames
      }
    };

    ws.onclose = (event) => {
      cleanupPendingRequests(`WebSocket disconnected (code: ${event.code})`);
      setConnectionStatus('disconnected');
      wsRef.current = null;
    };

    ws.onerror = () => {
      cleanupPendingRequests('WebSocket encountered a network error');
      setConnectionStatus('disconnected');
    };
  }, [currentUserId, cleanupPendingRequests, dispatchToSubscribers]);

  const disconnect = useCallback(() => {
    if (wsRef.current) {
      wsRef.current.close(1000, 'User logged out');
      wsRef.current = null;
    }
    cleanupPendingRequests('WebSocket connection closed by client');
    setConnectionStatus('disconnected');
  }, [cleanupPendingRequests]);

  // Lifecycle bound strictly to currentUserId
  useEffect(() => {
    if (currentUserId) {
      connect();
    } else {
      disconnect();
    }

    return () => {
      if (wsRef.current) {
        wsRef.current.close(1000, 'Provider unmounting');
        wsRef.current = null;
      }
      cleanupPendingRequests('Component unmounted');
    };
  }, [currentUserId, connect, disconnect, cleanupPendingRequests]);

  /**
   * Sends a direct message frame over the WebSocket.
   * Correlates response via requestId.
   *
   * @param {Object} params
   * @param {string} params.id - Client-generated message UUID
   * @param {string} params.to - Recipient user UUID
   * @param {string} params.content - Message text
   * @param {string} [params.requestId] - Client request UUID
   * @returns {Promise<{ event: string, status: string, messageId: string }>}
   */
  const sendDirectMessage = useCallback(
    ({ id, to, content, requestId }) => {
      if (!wsRef.current || wsRef.current.readyState !== WebSocket.OPEN) {
        return Promise.reject({
          code: 'NOT_CONNECTED',
          message: 'WebSocket is not connected',
        });
      }

      const activeRequestId = requestId || crypto.randomUUID();

      const frame = {
        type: 'send_message',
        requestId: activeRequestId,
        payload: {
          id,
          to,
          content,
        },
      };

      return new Promise((resolve, reject) => {
        const timeoutId = setTimeout(() => {
          pendingRequests.current.delete(activeRequestId);
          reject({
            code: 'TIMEOUT',
            message: 'Message acknowledgment timed out after 10000ms',
          });
        }, 10000);

        pendingRequests.current.set(activeRequestId, {
          resolve,
          reject,
          timeoutId,
          payload: frame.payload,
        });

        try {
          wsRef.current.send(JSON.stringify(frame));
        } catch (err) {
          clearTimeout(timeoutId);
          pendingRequests.current.delete(activeRequestId);
          reject({
            code: 'DISCONNECTED',
            message: 'Failed to write frame to WebSocket',
          });
        }
      });
    },
    []
  );

  /**
   * Registers a listener for an incoming WebSocket event type.
   *
   * @param {string} eventType - e.g. 'receive_message'
   * @param {Function} callback - (payload, requestId) => void
   * @returns {Function} unsubscribe
   */
  const subscribe = useCallback((eventType, callback) => {
    if (!subscribersRef.current.has(eventType)) {
      subscribersRef.current.set(eventType, new Set());
    }
    const set = subscribersRef.current.get(eventType);
    set.add(callback);

    return () => {
      set.delete(callback);
      if (set.size === 0) {
        subscribersRef.current.delete(eventType);
      }
    };
  }, []);

  const value = {
    connectionStatus,
    isConnected: connectionStatus === 'connected',
    sendDirectMessage,
    subscribe,
    reconnect: connect,
  };

  return <WebSocketContext.Provider value={value}>{children}</WebSocketContext.Provider>;
}

export default WebSocketProvider;
