import { useState, useEffect, useRef, useCallback } from 'react';
import { useAuth } from './useAuth';
import { useWebSocket } from './useWebSocket';
import { messagesApi } from '../api/messages';

/**
 * Known retryable error codes for direct messaging.
 */
export const RETRYABLE_ERROR_CODES = new Set([
  'RATE_LIMITED',
  'DEPENDENCY_UNAVAILABLE',
  'TIMEOUT',
  'DISCONNECTED',
  'NOT_CONNECTED',
]);

/**
 * Checks whether an error code can be retried.
 *
 * @param {string|null|undefined} code
 * @returns {boolean}
 */
export function isRetryableError(code) {
  if (!code || typeof code !== 'string') return false;
  return RETRYABLE_ERROR_CODES.has(code);
}

/**
 * Evaluates whether transitioning from currentStatus to nextStatus is monotonically valid.
 * Enforces that 'sent' is terminal and can never regress.
 *
 * @param {string} currentStatus - 'sending' | 'sent' | 'interrupted' | 'failed'
 * @param {string} nextStatus - 'sending' | 'sent' | 'interrupted' | 'failed'
 * @param {string|null} [errorCode]
 * @returns {boolean}
 */
export function canTransitionStatus(currentStatus, nextStatus, errorCode = null) {
  if (currentStatus === 'sent') {
    // sent is terminal and can never regress
    return false;
  }
  if (currentStatus === 'sending') {
    return nextStatus === 'sent' || nextStatus === 'interrupted' || nextStatus === 'failed';
  }
  if (currentStatus === 'interrupted') {
    return nextStatus === 'sending' || nextStatus === 'sent';
  }
  if (currentStatus === 'failed') {
    if (nextStatus === 'sent') return true;
    if (nextStatus === 'sending') {
      return isRetryableError(errorCode);
    }
    return false;
  }
  return false;
}

/**
 * Normalizes an ISO-8601 UTC timestamp string to uniform microsecond precision (6 decimal places)
 * so lexical comparison accurately reflects chronological time across differing fractional precisions.
 * e.g., "2026-11-20T10:00:00.123Z"    -> "2026-11-20T10:00:00.123000Z"
 *       "2026-11-20T10:00:00.123456Z" -> "2026-11-20T10:00:00.123456Z"
 *       "2026-11-20T10:00:00Z"         -> "2026-11-20T10:00:00.000000Z"
 *
 * @param {string} isoString
 * @returns {string}
 */
export function normalizeIsoTimestamp(isoString) {
  if (!isoString || typeof isoString !== 'string') return '';
  const match = isoString.match(/^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d+))?Z?$/);
  if (!match) return isoString;
  const base = match[1];
  const fraction = (match[2] || '').padEnd(6, '0').slice(0, 6);
  return `${base}.${fraction}Z`;
}

/**
 * Compares two messages chronologically:
 * 1. Normalized microsecond ISO-8601 string comparison.
 * 2. Deterministic UUID tie-breaker.
 *
 * @param {Object} a
 * @param {Object} b
 * @returns {number}
 */
export function compareMessageOrder(a, b) {
  const normA = normalizeIsoTimestamp(a.createdAt);
  const normB = normalizeIsoTimestamp(b.createdAt);
  const timeDiff = normA.localeCompare(normB);
  if (timeDiff !== 0) return timeDiff;
  const idA = (a.id || '').toLowerCase();
  const idB = (b.id || '').toLowerCase();
  if (idA < idB) return -1;
  if (idA > idB) return 1;
  return 0;
}

/**
 * Merges an incoming message update with an existing message entry with strict field-level precedence.
 * Guarantees monotonic state transitions and protects authoritative server fields from being overwritten.
 *
 * @param {Object} existing - Current message in state
 * @param {Object} incoming - Newly arrived message or update
 * @returns {Object} Merged message object
 */
export function mergeMessage(existing, incoming) {
  if (!existing) return incoming;
  if (!incoming) return existing;

  const candidateStatus = incoming.status || (incoming.deliveredAt || incoming.readAt ? 'sent' : existing.status);
  const candidateErrorCode = incoming.error?.code || null;

  let targetStatus = existing.status;
  let targetError = existing.error;

  if (canTransitionStatus(existing.status, candidateStatus, candidateErrorCode)) {
    targetStatus = candidateStatus;
    targetError = incoming.error !== undefined ? incoming.error : (candidateStatus === 'sent' ? null : existing.error);
  }

  const mergedDeliveredAt = incoming.deliveredAt !== undefined ? incoming.deliveredAt : existing.deliveredAt;
  const mergedReadAt = incoming.readAt !== undefined ? incoming.readAt : existing.readAt;

  return {
    id: incoming.id || existing.id,
    senderId: incoming.senderId ?? incoming.from ?? existing.senderId,
    recipientId: incoming.recipientId ?? incoming.receiverId ?? incoming.to ?? existing.recipientId,
    content: incoming.content ?? existing.content,
    createdAt: incoming.createdAt ?? existing.createdAt,
    deliveredAt: mergedReadAt && !mergedDeliveredAt ? mergedReadAt : mergedDeliveredAt,
    readAt: mergedReadAt,
    status: targetStatus,
    error: targetStatus === 'sent' ? null : targetError,
    requestId: targetStatus === 'sent' ? undefined : (incoming.requestId ?? existing.requestId),
  };
}

/**
 * Deduplicates and sorts messages chronologically.
 *
 * @param {Array<Object>} list
 * @returns {Array<Object>}
 */
export function sortAndDeduplicateMessages(list) {
  if (!Array.isArray(list)) return [];
  const map = new Map();
  for (const item of list) {
    if (!item?.id) continue;
    if (!map.has(item.id)) {
      map.set(item.id, item);
    } else {
      map.set(item.id, mergeMessage(map.get(item.id), item));
    }
  }
  return Array.from(map.values()).sort(compareMessageOrder);
}

/**
 * Hook managing active direct message thread history, pagination, optimistic sending, and live updates.
 *
 * @param {string} activeUserId - Target conversation partner UUID
 */
export function useDirectMessages(activeUserId) {
  const { user } = useAuth();
  const currentUserId = user?.id;
  const {
    isConnected,
    sendDirectMessage,
    sendReadReceipts,
    subscribe,
    reconcileSettledMessages,
    retryHead,
    discardHead,
  } = useWebSocket();

  const [messages, setMessages] = useState([]);
  const [isLoading, setIsLoading] = useState(false);
  const [isLoadingEarlier, setIsLoadingEarlier] = useState(false);
  const [hasMore, setHasMore] = useState(false);
  const [nextBefore, setNextBefore] = useState(null);
  const [error, setError] = useState(null);
  const [loadEarlierError, setLoadEarlierError] = useState(null);

  const conversationGenRef = useRef(0);
  const abortControllerRef = useRef(null);

  // 3-state read receipt tracking
  const confirmedReadIdsRef = useRef(new Set());
  const inFlightIdsRef = useRef(new Set());
  const inFlightRequestsRef = useRef(new Map()); // requestId -> Array<messageId>

  /**
   * Loads initial message history when activeUserId changes.
   * Cancels prior requests and protects against stale cross-conversation response contamination.
   */
  useEffect(() => {
    conversationGenRef.current += 1;
    const currentGen = conversationGenRef.current;

    if (abortControllerRef.current) {
      abortControllerRef.current.abort();
    }
    const controller = new AbortController();
    abortControllerRef.current = controller;

    setMessages([]);
    setHasMore(false);
    setNextBefore(null);
    setError(null);
    setLoadEarlierError(null);

    // Reset read receipt tracking for new active conversation
    confirmedReadIdsRef.current = new Set();
    inFlightIdsRef.current = new Set();
    inFlightRequestsRef.current = new Map();

    if (!activeUserId || !currentUserId || activeUserId === currentUserId) {
      setIsLoading(false);
      return;
    }

    setIsLoading(true);

    messagesApi
      .getDirectMessages({
        userId: activeUserId,
        limit: 50,
        signal: controller.signal,
      })
      .then((data) => {
        if (currentGen !== conversationGenRef.current || controller.signal.aborted) {
          return;
        }

        const rawList = data?.messages || [];
        rawList.forEach((m) => {
          if (m.readAt) {
            confirmedReadIdsRef.current.add(m.id);
          }
        });

        const normalizedList = rawList.map((m) => ({
          id: m.id,
          senderId: m.senderId,
          recipientId: m.receiverId,
          content: m.content,
          createdAt: m.createdAt,
          deliveredAt: m.deliveredAt || null,
          readAt: m.readAt || null,
          status: 'sent',
          error: null,
        }));

        if (typeof reconcileSettledMessages === 'function') {
          reconcileSettledMessages(rawList);
        }

        setMessages((prev) => sortAndDeduplicateMessages([...normalizedList, ...prev]));
        setHasMore(Boolean(data?.page?.hasMore && data?.page?.nextBefore));
        setNextBefore(data?.page?.nextBefore || null);
        setIsLoading(false);
      })
      .catch((err) => {
        if (currentGen !== conversationGenRef.current || controller.signal.aborted) {
          return;
        }
        setError(err.message || 'Failed to load conversation history');
        setIsLoading(false);
      });

    return () => {
      controller.abort();
    };
  }, [activeUserId, currentUserId, reconcileSettledMessages]);

  /**
   * Paginates backwards to retrieve earlier messages using opaque cursor.
   */
  const loadEarlierMessages = useCallback(async () => {
    if (isLoadingEarlier || !hasMore || !nextBefore || !activeUserId) {
      return;
    }

    const currentGen = conversationGenRef.current;
    setIsLoadingEarlier(true);
    setLoadEarlierError(null);

    try {
      const data = await messagesApi.getDirectMessages({
        userId: activeUserId,
        limit: 50,
        before: nextBefore,
      });

      if (currentGen !== conversationGenRef.current) {
        return;
      }

      const rawList = data?.messages || [];
      rawList.forEach((m) => {
        if (m.readAt) {
          confirmedReadIdsRef.current.add(m.id);
        }
      });
      const normalizedList = rawList.map((m) => ({
        id: m.id,
        senderId: m.senderId,
        recipientId: m.receiverId,
        content: m.content,
        createdAt: m.createdAt,
        deliveredAt: m.deliveredAt || null,
        readAt: m.readAt || null,
        status: 'sent',
        error: null,
      }));

      setMessages((prev) => sortAndDeduplicateMessages([...normalizedList, ...prev]));
      setHasMore(Boolean(data?.page?.hasMore && data?.page?.nextBefore));
      setNextBefore(data?.page?.nextBefore || null);
    } catch (err) {
      if (currentGen !== conversationGenRef.current) return;
      setLoadEarlierError(err.message || 'Failed to load earlier messages');
    } finally {
      if (currentGen === conversationGenRef.current) {
        setIsLoadingEarlier(false);
      }
    }
  }, [isLoadingEarlier, hasMore, nextBefore, activeUserId]);

  /**
   * Subscribes to live incoming direct messages for the active conversation.
   * Only appends if the message sender matches activeUserId.
   */
  useEffect(() => {
    if (!activeUserId) return;

    const unsubscribe = subscribe('receive_message', (payload) => {
      if (!payload || payload.from !== activeUserId) {
        return;
      }

      const incoming = {
        id: payload.id,
        senderId: payload.from,
        recipientId: currentUserId,
        content: payload.content,
        createdAt: payload.createdAt,
        deliveredAt: null,
        readAt: null,
        status: 'sent',
        error: null,
      };

      setMessages((prev) => sortAndDeduplicateMessages([...prev, incoming]));
    });

    return unsubscribe;
  }, [activeUserId, currentUserId, subscribe]);

  /**
   * Subscribes to reconnection events to reconcile settled messages and refresh history.
   */
  useEffect(() => {
    if (!subscribe || !activeUserId || !currentUserId || activeUserId === currentUserId) {
      return;
    }

    const unsubscribe = subscribe('reconnected', async () => {
      const currentGen = conversationGenRef.current;
      try {
        const data = await messagesApi.getDirectMessages({
          userId: activeUserId,
          limit: 50,
        });

        if (currentGen !== conversationGenRef.current) return;

        const rawList = data?.messages || [];
        rawList.forEach((m) => {
          if (m.readAt) {
            confirmedReadIdsRef.current.add(m.id);
          }
        });
        const normalizedList = rawList.map((m) => ({
          id: m.id,
          senderId: m.senderId,
          recipientId: m.receiverId,
          content: m.content,
          createdAt: m.createdAt,
          deliveredAt: m.deliveredAt || null,
          readAt: m.readAt || null,
          status: 'sent',
          error: null,
        }));

        if (typeof reconcileSettledMessages === 'function') {
          reconcileSettledMessages(rawList);
        }

        setMessages((prev) => sortAndDeduplicateMessages([...normalizedList, ...prev]));
      } catch (err) {
        // Handled silently during background reconnect recovery
      }
    });

    return unsubscribe;
  }, [subscribe, activeUserId, currentUserId, reconcileSettledMessages]);

  /**
   * Subscribes to live receipt updates (delivered_messages and read_messages)
   * and read receipt ACKs.
   */
  useEffect(() => {
    if (!subscribe) return;

    const unsubscribeDelivered = subscribe('delivered_messages', (payload) => {
      if (!payload || !Array.isArray(payload.messageIds) || payload.messageIds.length === 0) return;
      const idSet = new Set(payload.messageIds);
      const now = new Date().toISOString();
      setMessages((prev) =>
        prev.map((m) => {
          if (idSet.has(m.id)) {
            return mergeMessage(m, {
              deliveredAt: m.deliveredAt || now,
            });
          }
          return m;
        })
      );
    });

    const unsubscribeRead = subscribe('read_messages', (payload) => {
      if (!payload || !Array.isArray(payload.messageIds) || payload.messageIds.length === 0) return;
      const idSet = new Set(payload.messageIds);
      const now = new Date().toISOString();
      setMessages((prev) =>
        prev.map((m) => {
          if (idSet.has(m.id)) {
            return mergeMessage(m, {
              readAt: m.readAt || now,
              deliveredAt: m.deliveredAt || m.readAt || now,
            });
          }
          return m;
        })
      );
    });

    const unsubscribeAck = subscribe('ack', (payload, requestId) => {
      if (payload?.event === 'read_messages') {
        if (requestId && inFlightRequestsRef.current.has(requestId)) {
          const batch = inFlightRequestsRef.current.get(requestId);
          batch.forEach((id) => {
            confirmedReadIdsRef.current.add(id);
            inFlightIdsRef.current.delete(id);
          });
          inFlightRequestsRef.current.delete(requestId);
        }
        if (Array.isArray(payload.messageIds)) {
          payload.messageIds.forEach((id) => {
            confirmedReadIdsRef.current.add(id);
            inFlightIdsRef.current.delete(id);
          });
        }
      }
    });

    const unsubscribeReconnected = subscribe('reconnected', () => {
      // Clear in-flight trackers so unconfirmed read receipts can retry
      inFlightIdsRef.current.clear();
      inFlightRequestsRef.current.clear();
    });

    return () => {
      unsubscribeDelivered();
      unsubscribeRead();
      unsubscribeAck();
      unsubscribeReconnected();
    };
  }, [subscribe]);

  /**
   * Outbound read receipt emission:
   * When conversation is active with peerUserId, dispatches read_messages
   * for unread messages sent by peer to current user.
   */
  useEffect(() => {
    if (!isConnected || !activeUserId || !currentUserId || activeUserId === currentUserId) {
      return;
    }

    const unreadFromPeer = messages.filter(
      (m) =>
        m &&
        m.senderId === activeUserId &&
        (m.recipientId || m.receiverId) === currentUserId &&
        m.readAt === null &&
        !confirmedReadIdsRef.current.has(m.id) &&
        !inFlightIdsRef.current.has(m.id)
    );

    if (unreadFromPeer.length === 0) return;

    const READ_IDS_MAX = 100;
    for (let i = 0; i < unreadFromPeer.length; i += READ_IDS_MAX) {
      const slice = unreadFromPeer.slice(i, i + READ_IDS_MAX);
      const messageIds = slice.map((m) => m.id);

      messageIds.forEach((id) => inFlightIdsRef.current.add(id));
      const reqId = sendReadReceipts?.({
        to: activeUserId,
        messageIds,
      });

      if (reqId) {
        inFlightRequestsRef.current.set(reqId, messageIds);
      } else {
        messageIds.forEach((id) => inFlightIdsRef.current.delete(id));
      }
    }
  }, [messages, isConnected, activeUserId, currentUserId, sendReadReceipts]);

  /**
   * Sends an outgoing direct message with optimistic local rendering.
   *
   * @param {string} content
   * @returns {Promise<{ ok: boolean, messageId?: string, error?: any }>}
   */
  const sendMessage = useCallback(
    async (content) => {
      if (!content || typeof content !== 'string') return { ok: false };
      const trimmed = content.trim();
      if (!trimmed || !activeUserId || !currentUserId) return { ok: false };

      const messageId = crypto.randomUUID();
      const requestId = crypto.randomUUID();

      const optimisticMsg = {
        id: messageId,
        senderId: currentUserId,
        recipientId: activeUserId,
        content: trimmed,
        createdAt: new Date().toISOString(),
        deliveredAt: null,
        readAt: null,
        status: 'sending',
        error: null,
        requestId,
      };

      // Optimistically append to state
      setMessages((prev) => sortAndDeduplicateMessages([...prev, optimisticMsg]));

      const handleStatusChange = (nextStatus, nextError) => {
        setMessages((prev) =>
          prev.map((m) =>
            m.id === messageId
              ? mergeMessage(m, { status: nextStatus, error: nextError })
              : m
          )
        );
      };

      try {
        await sendDirectMessage({
          id: messageId,
          to: activeUserId,
          content: trimmed,
          requestId,
          onStatusChange: handleStatusChange,
        });

        // Mark as sent upon server ACK or REST reconciliation
        setMessages((prev) =>
          prev.map((m) =>
            m.id === messageId
              ? mergeMessage(m, { status: 'sent', error: null })
              : m
          )
        );

        return { ok: true, messageId, content: trimmed, createdAt: optimisticMsg.createdAt };
      } catch (err) {
        const errCode = err?.code || 'FAILED';
        const isInterrupted = errCode === 'NOT_CONNECTED' || errCode === 'DISCONNECTED' || errCode === 'TIMEOUT';

        const nextStatus = isInterrupted ? 'interrupted' : 'failed';
        const nextError = {
          code: errCode,
          message: isInterrupted
            ? (errCode === 'NOT_CONNECTED' ? 'WebSocket is not connected' : 'Sending interrupted — connection lost')
            : (err?.message || 'Failed to send message'),
        };

        setMessages((prev) =>
          prev.map((m) =>
            m.id === messageId
              ? mergeMessage(m, { status: nextStatus, error: nextError })
              : m
          )
        );

        return { ok: false, error: nextError };
      }
    },
    [activeUserId, currentUserId, sendDirectMessage]
  );

  /**
   * Retries sending an interrupted or failed message.
   * Preserves message ID, recipient, and content; resumes head if queued or enqueues anew.
   *
   * @param {string} messageId
   */
  const retryMessage = useCallback(
    async (messageId) => {
      const msg = messages.find((m) => m.id === messageId);
      if (!msg) return { ok: false };

      // Only retryable errors or interrupted messages can be retried
      if (msg.status === 'sent') return { ok: false };
      if (msg.status === 'failed' && !isRetryableError(msg.error?.code)) return { ok: false };

      // First attempt to resume paused queue head
      if (retryHead && retryHead(messageId)) {
        return { ok: true, messageId, content: msg.content, createdAt: msg.createdAt };
      }

      const handleStatusChange = (nextStatus, nextError) => {
        setMessages((prev) =>
          prev.map((m) =>
            m.id === messageId
              ? mergeMessage(m, { status: nextStatus, error: nextError })
              : m
          )
        );
      };

      setMessages((prev) =>
        prev.map((m) =>
          m.id === messageId
            ? mergeMessage(m, { status: 'sending', error: null })
            : m
        )
      );

      try {
        await sendDirectMessage({
          id: msg.id,
          to: msg.recipientId,
          content: msg.content,
          onStatusChange: handleStatusChange,
        });

        setMessages((prev) =>
          prev.map((m) =>
            m.id === messageId
              ? mergeMessage(m, { status: 'sent', error: null })
              : m
          )
        );

        return { ok: true, messageId: msg.id, content: msg.content, createdAt: msg.createdAt || new Date().toISOString() };
      } catch (err) {
        const errCode = err?.code || 'FAILED';
        const isInterrupted = errCode === 'NOT_CONNECTED' || errCode === 'DISCONNECTED' || errCode === 'TIMEOUT';

        const nextStatus = isInterrupted ? 'interrupted' : 'failed';
        const nextError = {
          code: errCode,
          message: isInterrupted
            ? (errCode === 'NOT_CONNECTED' ? 'WebSocket is not connected' : 'Sending interrupted — connection lost')
            : (err?.message || 'Failed to send message'),
        };

        setMessages((prev) =>
          prev.map((m) =>
            m.id === messageId
              ? mergeMessage(m, { status: nextStatus, error: nextError })
              : m
          )
        );

        return { ok: false, error: nextError };
      }
    },
    [messages, retryHead, sendDirectMessage]
  );

  /**
   * Discards an unresolved or interrupted message, unblocking the FIFO queue if at head.
   *
   * @param {string} messageId
   */
  const discardMessage = useCallback(
    (messageId) => {
      if (!messageId) return;
      if (discardHead) {
        discardHead(messageId);
      }
      setMessages((prev) => prev.filter((m) => m.id !== messageId));
    },
    [discardHead]
  );

  return {
    messages,
    isLoading,
    isLoadingEarlier,
    hasMore,
    error,
    loadEarlierError,
    loadEarlierMessages,
    sendMessage,
    retryMessage,
    discardMessage,
    isConnected,
  };
}

export default useDirectMessages;
