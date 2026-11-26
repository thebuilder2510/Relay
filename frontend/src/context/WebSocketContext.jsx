import React, { createContext, useState, useEffect, useRef, useCallback } from 'react';
import { useAuth } from '../hooks/useAuth';
import {
  createFifoQueueEngine,
  NON_RETRYABLE_ERRORS,
} from './fifoQueueEngine';
import { groupsApi } from '../api/groups';
import { messagesApi } from '../api/messages';

export const WebSocketContext = createContext(null);
export { NON_RETRYABLE_ERRORS };

const MAX_RECONNECT_ATTEMPTS = 10;
const INITIAL_BACKOFF_MS = 1000;
const BACKOFF_MULTIPLIER = 1.5;
const MAX_BACKOFF_MS = 30000; // 30s cap per baseline spec
const JITTER_FACTOR = 0.2; // +/- 20%
const STABILIZATION_WINDOW_MS = 5000; // 5s sustained connection resets attempts

/**
 * WebSocketProvider
 *
 * Implements FE-006:
 * - Exponential backoff with jitter and 5s stabilization window.
 * - Single-lane in-memory FIFO outbound queue (Head-of-Line blocking) via fifoQueueEngine.
 * - Shared atomic settlement (settleHeadSuccess) for both WebSocket ACKs and REST recovery.
 * - QUEUE-014 REST recovery queue reconciliation (reconcileSettledMessages).
 * - Multi-field ownership validation (id, senderId, receiverId).
 * - Strict local close code whitelist (1000 & 3000 only).
 * - React Strict Mode lifecycle separation.
 * - Window online/offline event handlers.
 */
export function WebSocketProvider({ children }) {
  const { user } = useAuth();
  const currentUserId = user?.id;
  const currentUserIdRef = useRef(currentUserId);
  currentUserIdRef.current = currentUserId;

  const [connectionStatus, setConnectionStatus] = useState('disconnected'); // 'connecting' | 'connected' | 'disconnected'
  const [activeConnectionGen, setActiveConnectionGen] = useState(null);
  const activeConnectionGenRef = useRef(null);
  const [reconnectAttempt, setReconnectAttempt] = useState(0);
  const [hasConnected, setHasConnected] = useState(false);
  const [isQueuePaused, setIsQueuePaused] = useState(false);

  const wsRef = useRef(null);
  const sessionGenRef = useRef(0);
  const connectionGenRef = useRef(0);
  const hasConnectedRef = useRef(false); // Distinguishes initial connection from reconnection

  // Independent timer token refs
  const reconnectTokenRef = useRef(0);
  const reconnectTimerRef = useRef(null);
  const stabilizeTokenRef = useRef(0);
  const stabilizeTimerRef = useRef(null);

  const reconnectAttemptsRef = useRef(0);
  const subscribersRef = useRef(new Map());

  // Helper to dispatch inbound frames to registered listeners
  const dispatchToSubscribers = useCallback((type, payload, requestId, meta) => {
    const listeners = subscribersRef.current.get(type);
    if (listeners && listeners.size > 0) {
      for (const callback of listeners) {
        try {
          callback(payload, requestId, meta);
        } catch (err) {
          console.error(`Error in WebSocket subscriber for [${type}]:`, err);
        }
      }
    }
  }, []);

  // Timer cancellation helpers with pre-clearing token invalidation
  const clearReconnectTimer = useCallback(() => {
    reconnectTokenRef.current++;
    if (reconnectTimerRef.current) {
      clearTimeout(reconnectTimerRef.current);
      reconnectTimerRef.current = null;
    }
  }, []);

  const clearStabilizeTimer = useCallback(() => {
    stabilizeTokenRef.current++;
    if (stabilizeTimerRef.current) {
      clearTimeout(stabilizeTimerRef.current);
      stabilizeTimerRef.current = null;
    }
  }, []);

  // Teardown enforcing local close code whitelist (1000 & 3000 only)
  const teardownSocket = useCallback((wsInstance, { reason, localCloseCode = 1000, localReasonText = '', observedCloseCode = null } = {}) => {
    if (wsInstance) {
      wsInstance.onopen = null;
      wsInstance.onmessage = null;
      wsInstance.onclose = null;
      wsInstance.onerror = null;

      if (wsInstance.readyState === WebSocket.OPEN || wsInstance.readyState === WebSocket.CONNECTING) {
        const safeCode = localCloseCode === 3000 ? 3000 : 1000;
        try {
          wsInstance.close(safeCode, localReasonText || reason || 'Normal Closure');
        } catch (err) {
          // Ignored if socket already closing
        }
      }
    }
    if (wsRef.current === wsInstance) {
      wsRef.current = null;
    }
    activeConnectionGenRef.current = null;
    setActiveConnectionGen(null);
  }, []);

  // Outbound FIFO Queue Engine
  const queueEngineRef = useRef(null);
  if (!queueEngineRef.current) {
    queueEngineRef.current = createFifoQueueEngine({
      getCurrentUserId: () => currentUserIdRef.current,
      isSocketOpen: () => Boolean(wsRef.current && wsRef.current.readyState === WebSocket.OPEN),
      sendFrame: (frame) => {
        if (wsRef.current && wsRef.current.readyState === WebSocket.OPEN) {
          wsRef.current.send(JSON.stringify(frame));
        }
      },
      onQueuePauseChange: (paused) => {
        setIsQueuePaused(paused);
      },
      getSessionGen: () => sessionGenRef.current,
      getConnectionGen: () => connectionGenRef.current,
    });
  }
  const queueEngine = queueEngineRef.current;

  /**
   * Autonomous background recovery for interrupted queue head upon reconnect.
   * Traverses keyset-paginated REST history (up to bounded budget) to search for the pending head.
   * Classifies absence as NOT_FOUND or INCONCLUSIVE without client/server timestamp comparisons.
   */
  const reconcilePendingHeadOnReconnect = useCallback(async () => {
    const head = queueEngine.getPendingHead();
    if (!head || !head.isPaused) return;

    const isGroup = head.type === 'send_group_message';
    const targetId = isGroup ? head.payload?.groupId : head.payload?.to;
    if (!targetId) return;

    const startSessionGen = sessionGenRef.current;
    const startConnGen = connectionGenRef.current;
    const startUserId = currentUserIdRef.current;

    queueEngine.setIsReconciling(true);

    try {
      const MAX_PAGES = 5;
      let page = 0;
      let cursor = null;
      let found = false;
      let exhausted = false;

      while (page < MAX_PAGES) {
        if (
          startSessionGen !== sessionGenRef.current ||
          startConnGen !== connectionGenRef.current ||
          startUserId !== currentUserIdRef.current
        ) {
          return;
        }

        let res;
        try {
          if (isGroup) {
            res = await groupsApi.getGroupMessages({
              groupId: targetId,
              limit: 50,
              before: cursor,
            });
          } else {
            res = await messagesApi.getDirectMessages({
              userId: targetId,
              limit: 50,
              before: cursor,
            });
          }
        } catch (fetchErr) {
          // Network or server error during history fetch; leave queue paused
          return;
        }

        if (
          startSessionGen !== sessionGenRef.current ||
          startConnGen !== connectionGenRef.current ||
          startUserId !== currentUserIdRef.current
        ) {
          return;
        }

        const messages = res?.messages || [];
        const settledCount = queueEngine.reconcileSettledMessages(messages);
        if (settledCount > 0) {
          found = true;
          break;
        }

        const pageInfo = res?.page;
        if (!pageInfo?.hasMore || !pageInfo?.nextBefore) {
          exhausted = true;
          break;
        }

        cursor = pageInfo.nextBefore;
        page++;
      }

      if (!found) {
        if (
          startSessionGen !== sessionGenRef.current ||
          startConnGen !== connectionGenRef.current ||
          startUserId !== currentUserIdRef.current
        ) {
          return;
        }

        const currentHead = queueEngine.getPendingHead();
        if (currentHead && currentHead.messageId === head.messageId) {
          if (exhausted) {
            queueEngine.markHeadInterrupted(
              'NOT_FOUND',
              'Message not found in server history after reconnect. Manual retry required.'
            );
          } else {
            queueEngine.markHeadInterrupted(
              'INCONCLUSIVE',
              'Delivery unconfirmed after reconnect. Please retry or discard.'
            );
          }
        }
      }
    } finally {
      if (
        startSessionGen === sessionGenRef.current &&
        startConnGen === connectionGenRef.current &&
        startUserId === currentUserIdRef.current
      ) {
        queueEngine.setIsReconciling(false);
        queueEngine.processQueue();
      }
    }
  }, [queueEngine]);

  /**
   * Centralized Authoritative Reconnect Scheduler.
   */
  const scheduleReconnect = useCallback((socketSessionGen) => {
    if (reconnectAttemptsRef.current >= MAX_RECONNECT_ATTEMPTS) {
      return; // Max retries exhausted, requires manual reconnect or online event
    }

    const attempt = reconnectAttemptsRef.current++;
    setReconnectAttempt(reconnectAttemptsRef.current);
    const base = Math.min(MAX_BACKOFF_MS, INITIAL_BACKOFF_MS * Math.pow(BACKOFF_MULTIPLIER, attempt));
    const jitter = base * (1 + (Math.random() * 2 - 1) * JITTER_FACTOR);
    const delay = Math.round(jitter);

    clearReconnectTimer();
    const token = ++reconnectTokenRef.current;
    reconnectTimerRef.current = setTimeout(() => {
      if (token !== reconnectTokenRef.current) return;
      reconnectTimerRef.current = null;
      if (socketSessionGen === sessionGenRef.current) {
        connect();
      }
    }, delay);
  }, [clearReconnectTimer]);

  /**
   * Connects native WebSocket with generation capture.
   */
  const connect = useCallback(() => {
    if (!currentUserIdRef.current) return;
    if (wsRef.current && (wsRef.current.readyState === WebSocket.OPEN || wsRef.current.readyState === WebSocket.CONNECTING)) {
      return;
    }

    clearReconnectTimer();
    setConnectionStatus('connecting');

    const socketSessionGen = sessionGenRef.current;
    const socketConnGen = ++connectionGenRef.current;

    const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const wsUrl = `${protocol}//${window.location.host}/ws`;

    const ws = new WebSocket(wsUrl);
    wsRef.current = ws;

    ws.onopen = () => {
      // Stale socket check
      if (socketSessionGen !== sessionGenRef.current || socketConnGen !== connectionGenRef.current) {
        teardownSocket(ws, { reason: 'STALE_GENERATION_DROPPED', localCloseCode: 1000 });
        return;
      }

      const isReconnect = hasConnectedRef.current;
      hasConnectedRef.current = true;
      setHasConnected(true);

      activeConnectionGenRef.current = socketConnGen;
      setActiveConnectionGen(socketConnGen);

      setConnectionStatus('connected');

      // Sustained connection stabilization (5s resets backoff attempts)
      clearStabilizeTimer();
      const token = ++stabilizeTokenRef.current;
      stabilizeTimerRef.current = setTimeout(() => {
        if (token !== stabilizeTokenRef.current) return;
        stabilizeTimerRef.current = null;
        if (socketSessionGen === sessionGenRef.current && socketConnGen === connectionGenRef.current) {
          reconnectAttemptsRef.current = 0;
          setReconnectAttempt(0);
        }
      }, STABILIZATION_WINDOW_MS);

      // Dispatch 'reconnected' event ONLY if genuine reconnection
      if (isReconnect) {
        const meta = {
          sessionGen: socketSessionGen,
          connectionGen: socketConnGen,
        };
        dispatchToSubscribers('reconnected', meta, null, meta);
        reconcilePendingHeadOnReconnect();
      }

      // Resume queue processing
      queueEngine.handleConnect();
    };

    ws.onmessage = (event) => {
      // Receiving socket validity check: must belong to the active, open socket
      if (
        socketSessionGen !== sessionGenRef.current ||
        socketConnGen !== activeConnectionGenRef.current ||
        wsRef.current !== ws ||
        ws.readyState !== WebSocket.OPEN
      ) {
        return;
      }

      try {
        const data = JSON.parse(event.data);
        if (!data || typeof data !== 'object') return;
        const { type, requestId, payload } = data;

        if (type === 'ack' && requestId) {
          queueEngine.handleAck(requestId, payload);
        } else if (type === 'error' && requestId) {
          queueEngine.handleError(requestId, payload);
        }

        const meta = {
          sessionGen: socketSessionGen,
          connectionGen: socketConnGen,
        };
        dispatchToSubscribers(type, payload, requestId, meta);
      } catch (err) {
        // Discard unparseable frames
      }
    };

    ws.onclose = (event) => {
      if (socketSessionGen !== sessionGenRef.current || socketConnGen !== connectionGenRef.current) {
        return;
      }

      activeConnectionGenRef.current = null;
      setActiveConnectionGen(null);

      teardownSocket(ws, {
        reason: 'NETWORK_DISCONNECT',
        observedCloseCode: event.code,
      });

      setConnectionStatus('disconnected');

      // Inform queue of socket drop (pauses active attempt)
      queueEngine.handleDisconnect();

      scheduleReconnect(socketSessionGen);
    };

    ws.onerror = () => {
      // Browser invokes onclose immediately following onerror
    };
  }, [clearReconnectTimer, clearStabilizeTimer, teardownSocket, dispatchToSubscribers, scheduleReconnect, queueEngine, reconcilePendingHeadOnReconnect]);

  // Window Online / Offline Handlers
  useEffect(() => {
    const handleOnline = () => {
      if (reconnectAttemptsRef.current >= MAX_RECONNECT_ATTEMPTS) {
        reconnectAttemptsRef.current = 0; // Reset exhaustion upon network restoration
      }
      connect();
    };

    const handleOffline = () => {
      clearReconnectTimer();
      if (wsRef.current) {
        teardownSocket(wsRef.current, { reason: 'NETWORK_DISCONNECT' });
      }
      setConnectionStatus('disconnected');
      queueEngine.handleDisconnect();
    };

    window.addEventListener('online', handleOnline);
    window.addEventListener('offline', handleOffline);
    return () => {
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('offline', handleOffline);
    };
  }, [connect, clearReconnectTimer, teardownSocket, queueEngine]);

  // Account Switch Lifecycle
  const handleAccountSwitch = useCallback((newUserId) => {
    sessionGenRef.current++;
    connectionGenRef.current++;
    hasConnectedRef.current = false;
    setHasConnected(false);
    activeConnectionGenRef.current = null;
    setActiveConnectionGen(null);

    clearReconnectTimer();
    clearStabilizeTimer();

    // Purge previous account's queue and reject in-flight promises
    queueEngine.handleAccountSwitch(newUserId);

    if (wsRef.current) {
      teardownSocket(wsRef.current, {
        reason: 'ACCOUNT_SWITCH',
        localCloseCode: 1000,
        localReasonText: 'Account switched',
      });
    }

    setConnectionStatus('disconnected');
    reconnectAttemptsRef.current = 0;
    setReconnectAttempt(0);

    if (newUserId) {
      connect();
    }
  }, [clearReconnectTimer, clearStabilizeTimer, teardownSocket, connect, queueEngine]);

  // Authenticated user effect
  useEffect(() => {
    handleAccountSwitch(currentUserId);
  }, [currentUserId, handleAccountSwitch]);

  // Provider Unmount Lifecycle (React Strict Mode friendly)
  useEffect(() => {
    return () => {
      sessionGenRef.current++;
      connectionGenRef.current++;
      hasConnectedRef.current = false;
      setHasConnected(false);
      activeConnectionGenRef.current = null;
      setActiveConnectionGen(null);
      clearReconnectTimer();
      clearStabilizeTimer();
      if (wsRef.current) {
        teardownSocket(wsRef.current, {
          reason: 'PROVIDER_UNMOUNT',
          localCloseCode: 1000,
          localReasonText: 'Provider unmounting',
        });
      }
    };
  }, [clearReconnectTimer, clearStabilizeTimer, teardownSocket]);

  /**
   * Sends a direct message by enqueuing into the single-lane FIFO queue.
   *
   * @param {Object} params
   * @param {string} params.id - Client-generated message UUID
   * @param {string} params.to - Recipient user UUID
   * @param {string} params.content - Message text
   * @param {Function} [params.onStatusChange] - Status transition callback
   * @returns {Promise<{ event: string, status: string, messageId: string }>}
   */
  const sendDirectMessage = useCallback(
    ({ id, to, content, onStatusChange }) => {
      return queueEngine.enqueue({ id, to, content, onStatusChange });
    },
    [queueEngine]
  );

  /**
   * Sends a group message by enqueuing into the shared single-lane FIFO queue.
   *
   * @param {Object} params
   * @param {string} params.id - Client-generated message UUID
   * @param {string} params.groupId - Target group UUID
   * @param {string} params.content - Message text
   * @param {Function} [params.onStatusChange] - Status transition callback
   * @returns {Promise<{ event: string, status: string, messageId: string }>}
   */
  const sendGroupMessage = useCallback(
    ({ id, groupId, content, onStatusChange }) => {
      return queueEngine.enqueueGroupMessage({ id, groupId, content, onStatusChange });
    },
    [queueEngine]
  );

  /**
   * Sends a read_messages frame over WebSocket for direct messaging read receipts.
   * Non-queue metadata frame (does not block FIFO queue).
   *
   * @param {Object} params
   * @param {string} params.to - Original sender UUID
   * @param {Array<string>} params.messageIds - Message UUIDs to mark read (<= 100)
   * @returns {string|null} Request UUID if sent, null otherwise
   */
  const sendReadReceipts = useCallback(
    ({ to, messageIds }) => {
      if (!wsRef.current || wsRef.current.readyState !== WebSocket.OPEN) {
        return null;
      }
      if (!to || !Array.isArray(messageIds) || messageIds.length === 0) {
        return null;
      }
      const requestId = crypto.randomUUID();
      const frame = {
        type: 'read_messages',
        requestId,
        payload: {
          to,
          messageIds,
        },
      };
      try {
        wsRef.current.send(JSON.stringify(frame));
        return requestId;
      } catch (err) {
        return null;
      }
    },
    []
  );

  /**
   * Exposes pending queue head for inspection.
   */
  const getPendingHead = useCallback(() => {
    return queueEngine.getPendingHead();
  }, [queueEngine]);

  /**
   * QUEUE-014: REST Recovery Queue Reconciliation.
   *
   * @param {Array<Object>} confirmedMessages
   * @returns {number}
   */
  const reconcileSettledMessages = useCallback(
    (confirmedMessages) => {
      return queueEngine.reconcileSettledMessages(confirmedMessages);
    },
    [queueEngine]
  );

  /**
   * Manually retries the paused queue head.
   *
   * @param {string} [messageId]
   * @returns {boolean}
   */
  const retryHead = useCallback(
    (messageId) => {
      return queueEngine.retryHead(messageId);
    },
    [queueEngine]
  );

  /**
   * Manually discards the paused or unresolved queue head.
   *
   * @param {string} [messageId]
   * @returns {boolean}
   */
  const discardHead = useCallback(
    (messageId) => {
      return queueEngine.discardHead(messageId);
    },
    [queueEngine]
  );

  /**
   * Manual reconnect after retry exhaustion.
   */
  const manualReconnect = useCallback(() => {
    reconnectAttemptsRef.current = 0;
    setReconnectAttempt(0);
    connect();
  }, [connect]);

  /**
   * Sends a direct typing or stop_typing frame over WebSocket.
   * Fire-and-forget direct transport: strictly non-queue.
   *
   * @param {Object} params
   * @param {string} params.to - Recipient user UUID
   * @param {boolean} params.isTyping - true for typing, false for stop_typing
   */
  const sendDirectTyping = useCallback(({ to, isTyping }) => {
    if (!wsRef.current || wsRef.current.readyState !== WebSocket.OPEN || !to) {
      return;
    }
    const frame = {
      type: isTyping ? 'typing' : 'stop_typing',
      requestId: crypto.randomUUID(),
      payload: { to },
    };
    try {
      wsRef.current.send(JSON.stringify(frame));
    } catch (err) {
      // Fire-and-forget
    }
  }, []);

  /**
   * Sends a group typing or group_stop_typing frame over WebSocket.
   * Fire-and-forget direct transport: strictly non-queue.
   *
   * @param {Object} params
   * @param {string} params.groupId - Group UUID
   * @param {boolean} params.isTyping - true for group_typing, false for group_stop_typing
   */
  const sendGroupTyping = useCallback(({ groupId, isTyping }) => {
    if (!wsRef.current || wsRef.current.readyState !== WebSocket.OPEN || !groupId) {
      return;
    }
    const frame = {
      type: isTyping ? 'group_typing' : 'group_stop_typing',
      requestId: crypto.randomUUID(),
      payload: { groupId },
    };
    try {
      wsRef.current.send(JSON.stringify(frame));
    } catch (err) {
      // Fire-and-forget
    }
  }, []);

  /**
   * Registers a listener for an incoming WebSocket event type.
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
    isReconnecting: Boolean(hasConnected && connectionStatus !== 'connected'),
    connectionGen: activeConnectionGen,
    reconnectAttempt,
    maxReconnectAttempts: MAX_RECONNECT_ATTEMPTS,
    hasConnected,
    isQueuePaused,
    sendDirectMessage,
    sendGroupMessage,
    sendReadReceipts,
    sendDirectTyping,
    sendGroupTyping,
    getPendingHead,
    subscribe,
    reconnect: manualReconnect,
    reconcileSettledMessages,
    retryHead,
    discardHead,
  };

  return <WebSocketContext.Provider value={value}>{children}</WebSocketContext.Provider>;
}

export default WebSocketProvider;
