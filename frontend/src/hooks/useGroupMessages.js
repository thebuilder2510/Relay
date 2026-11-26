import { useState, useEffect, useRef, useCallback } from 'react';
import { useAuth } from './useAuth';
import { useWebSocket } from './useWebSocket';
import { groupsApi } from '../api/groups';
import {
  isRetryableError,
  compareMessageOrder,
  mergeMessage,
  sortAndDeduplicateMessages,
} from './useDirectMessages';

/**
 * Hook managing active group conversation history, pagination, optimistic sending, and live updates.
 *
 * @param {string} groupId - Target group UUID
 */
export function useGroupMessages(groupId) {
  const { user } = useAuth();
  const currentUserId = user?.id;
  const {
    isConnected,
    sendGroupMessage,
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

  /**
   * Loads initial group message history when groupId changes.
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

    if (!groupId || !currentUserId) {
      setIsLoading(false);
      return;
    }

    setIsLoading(true);

    groupsApi
      .getGroupMessages({
        groupId,
        limit: 50,
        signal: controller.signal,
      })
      .then((data) => {
        if (currentGen !== conversationGenRef.current || controller.signal.aborted) {
          return;
        }

        const rawList = data?.messages || [];
        const normalizedList = rawList.map((m) => ({
          id: m.id,
          groupId: m.groupId,
          senderId: m.senderId,
          content: m.content,
          createdAt: m.createdAt,
          deliveredAt: null,
          readAt: null,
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
        setError(err.message || 'Failed to load group history');
        setIsLoading(false);
      });

    return () => {
      controller.abort();
    };
  }, [groupId, currentUserId, reconcileSettledMessages]);

  /**
   * Paginates backwards to retrieve earlier group messages using opaque cursor.
   */
  const loadEarlierMessages = useCallback(async () => {
    if (isLoadingEarlier || !hasMore || !nextBefore || !groupId) {
      return;
    }

    const currentGen = conversationGenRef.current;
    setIsLoadingEarlier(true);
    setLoadEarlierError(null);

    try {
      const data = await groupsApi.getGroupMessages({
        groupId,
        limit: 50,
        before: nextBefore,
      });

      if (currentGen !== conversationGenRef.current) {
        return;
      }

      const rawList = data?.messages || [];
      const normalizedList = rawList.map((m) => ({
        id: m.id,
        groupId: m.groupId,
        senderId: m.senderId,
        content: m.content,
        createdAt: m.createdAt,
        deliveredAt: null,
        readAt: null,
        status: 'sent',
        error: null,
      }));

      setMessages((prev) => sortAndDeduplicateMessages([...normalizedList, ...prev]));
      setHasMore(Boolean(data?.page?.hasMore && data?.page?.nextBefore));
      setNextBefore(data?.page?.nextBefore || null);
    } catch (err) {
      if (currentGen !== conversationGenRef.current) return;
      setLoadEarlierError(err.message || 'Failed to load earlier group messages');
    } finally {
      if (currentGen === conversationGenRef.current) {
        setIsLoadingEarlier(false);
      }
    }
  }, [isLoadingEarlier, hasMore, nextBefore, groupId]);

  /**
   * Subscribes to live incoming group messages for the active group.
   */
  useEffect(() => {
    if (!groupId) return;

    const unsubscribe = subscribe('receive_group_message', (payload) => {
      if (!payload || payload.groupId !== groupId) {
        return;
      }

      const incoming = {
        id: payload.id,
        groupId: payload.groupId,
        senderId: payload.from,
        senderName: payload.name,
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
  }, [groupId, subscribe]);

  /**
   * Subscribes to reconnection events to reconcile settled messages and refresh history.
   */
  useEffect(() => {
    if (!subscribe || !groupId || !currentUserId) {
      return;
    }

    const unsubscribe = subscribe('reconnected', async () => {
      const currentGen = conversationGenRef.current;
      try {
        const data = await groupsApi.getGroupMessages({
          groupId,
          limit: 50,
        });

        if (currentGen !== conversationGenRef.current) return;

        const rawList = data?.messages || [];
        const normalizedList = rawList.map((m) => ({
          id: m.id,
          groupId: m.groupId,
          senderId: m.senderId,
          content: m.content,
          createdAt: m.createdAt,
          deliveredAt: null,
          readAt: null,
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
  }, [subscribe, groupId, currentUserId, reconcileSettledMessages]);

  /**
   * Sends an outgoing group message with optimistic local rendering.
   *
   * @param {string} content
   * @returns {Promise<{ ok: boolean, messageId?: string, error?: any }>}
   */
  const sendMessage = useCallback(
    async (content) => {
      if (!content || typeof content !== 'string') return { ok: false };
      const trimmed = content.trim();
      if (!trimmed || !groupId || !currentUserId) return { ok: false };

      const messageId = crypto.randomUUID();

      const optimisticMsg = {
        id: messageId,
        groupId,
        senderId: currentUserId,
        content: trimmed,
        createdAt: new Date().toISOString(),
        deliveredAt: null,
        readAt: null,
        status: 'sending',
        error: null,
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
        await sendGroupMessage({
          id: messageId,
          groupId,
          content: trimmed,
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
    [groupId, currentUserId, sendGroupMessage]
  );

  /**
   * Retries sending an interrupted or failed group message.
   *
   * @param {string} messageId
   */
  const retryMessage = useCallback(
    async (messageId) => {
      const msg = messages.find((m) => m.id === messageId);
      if (!msg) return { ok: false };

      if (msg.status === 'sent') return { ok: false };
      if (msg.status === 'failed' && !isRetryableError(msg.error?.code)) return { ok: false };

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
        await sendGroupMessage({
          id: msg.id,
          groupId: msg.groupId || groupId,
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
    [messages, retryHead, sendGroupMessage, groupId]
  );

  /**
   * Discards an unresolved or interrupted group message from queue and local state.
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

export default useGroupMessages;
