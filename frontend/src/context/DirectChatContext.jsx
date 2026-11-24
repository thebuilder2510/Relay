import React, { createContext, useState, useEffect, useRef, useCallback, useMemo } from 'react';
import { useAuth } from '../hooks/useAuth';
import { useWebSocket } from '../hooks/useWebSocket';
import { conversationsApi } from '../api/conversations';
import { normalizeIsoTimestamp } from '../hooks/useDirectMessages';

export const DirectChatContext = createContext(null);

/**
 * Compares two canonical UUID strings lexicographically using explicit JavaScript string comparison (<, >),
 * guaranteeing strict consistency with PostgreSQL's bytewise UUID ordering without locale sensitivity.
 *
 * @param {string} a
 * @param {string} b
 * @returns {number} -1 if a < b, 1 if a > b, 0 if equal
 */
export function compareUuid(a, b) {
  const strA = (a || '').toLowerCase();
  const strB = (b || '').toLowerCase();
  if (strA < strB) return -1;
  if (strA > strB) return 1;
  return 0;
}

/**
 * Compares two activity entries chronologically using:
 * 1. Normalized microsecond ISO-8601 timestamp string comparison
 * 2. Deterministic message ID comparison via explicit lexical compareUuid
 *
 * @param {Object} a - { lastMessageAt, lastMessageId, addedAt }
 * @param {Object} b - { lastMessageAt, lastMessageId, addedAt }
 * @returns {number} positive if a is newer than b, negative if older, 0 if equal
 */
export function compareActivity(a, b) {
  const normA = normalizeIsoTimestamp(a?.lastMessageAt || a?.addedAt);
  const normB = normalizeIsoTimestamp(b?.lastMessageAt || b?.addedAt);
  const timeDiff = normA.localeCompare(normB);
  if (timeDiff !== 0) return timeDiff;
  return compareUuid(a?.lastMessageId, b?.lastMessageId);
}

/**
 * Evaluates whether incoming activity is chronologically newer than existing activity.
 *
 * @param {Object} incoming
 * @param {Object} existing
 * @returns {boolean}
 */
export function isActivityNewer(incoming, existing) {
  if (!existing?.lastMessageAt && incoming?.lastMessageAt) return true;
  if (existing?.lastMessageAt && !incoming?.lastMessageAt) return false;
  return compareActivity(incoming, existing) > 0;
}

/**
 * Sorts two conversations descending (newest on top):
 * 1. compareActivity(b, a)
 * 2. Deterministic tie-breaker on compareUuid(b.id || b.userId, a.id || a.userId)
 *
 * @param {Object} a
 * @param {Object} b
 * @returns {number}
 */
export function compareConversations(a, b) {
  const actDiff = compareActivity(b, a);
  if (actDiff !== 0) return actDiff;
  return compareUuid(b.id || b.userId, a.id || a.userId);
}

/**
 * Maps a backend Conversation DTO to the frontend conversation state model.
 *
 * @param {Object} dto
 * @returns {Object|null}
 */
export function mapDtoToConversation(dto) {
  if (!dto) return null;
  return {
    id: dto.id || null,
    userId: dto.otherParticipant?.id || '',
    name: dto.otherParticipant?.name || `User (${dto.otherParticipant?.id?.slice(0, 8) || 'unknown'})`,
    lastMessage: dto.lastMessage?.content || null,
    lastMessageAt: dto.lastMessageAt || dto.lastMessage?.createdAt || null,
    lastMessageId: dto.lastMessage?.id || null,
    createdAt: dto.createdAt || null,
    isTemporary: false,
    addedAt: dto.createdAt || dto.lastMessageAt || new Date().toISOString(),
  };
}

/**
 * Merges incoming conversations into existing list with deduplication and race protection:
 * - Deduplicates by userId
 * - If existing item has strictly newer activity (e.g. from WebSocket frame while REST was in flight),
 *   preserves the newer in-memory message and activity timestamp
 * - Returns sorted array
 *
 * @param {Array<Object>} existingList
 * @param {Array<Object>} incomingList
 * @returns {Array<Object>}
 */
export function mergeConversations(existingList = [], incomingList = []) {
  const map = new Map();

  for (const conv of existingList) {
    if (conv?.userId) {
      map.set(conv.userId, conv);
    }
  }

  for (const incoming of incomingList) {
    if (!incoming?.userId) continue;

    const existing = map.get(incoming.userId);
    if (!existing) {
      map.set(incoming.userId, incoming);
    } else {
      if (isActivityNewer(existing, incoming)) {
        // Protect newer in-memory activity, merge server metadata
        map.set(incoming.userId, {
          ...existing,
          id: incoming.id || existing.id,
          name: incoming.name || existing.name,
          createdAt: incoming.createdAt || existing.createdAt,
          isTemporary: false,
        });
      } else {
        // Server item is newer or equal
        map.set(incoming.userId, {
          ...existing,
          ...incoming,
          isTemporary: false,
        });
      }
    }
  }

  return Array.from(map.values()).sort(compareConversations);
}

/**
 * DirectChatProvider
 *
 * Manages direct conversations with PostgreSQL as authoritative source of truth.
 * Strictly scoped to authenticated user ID.
 */
export function DirectChatProvider({ children }) {
  const { user } = useAuth();
  const currentUserId = user?.id;

  const [directChats, setDirectChats] = useState([]);
  const [isLoading, setIsLoading] = useState(Boolean(currentUserId));
  const [isLoadingMore, setIsLoadingMore] = useState(false);
  const [error, setError] = useState(null);
  const [nextCursor, setNextCursor] = useState(null);
  const [hasMore, setHasMore] = useState(false);

  // Mutable refs to prevent stale closures and manage request lifecycle
  const directChatsRef = useRef(directChats);
  directChatsRef.current = directChats;

  const activeUserIdRef = useRef(currentUserId);
  const abortControllerRef = useRef(null);

  // Fetch initial conversations whenever authenticated user changes
  useEffect(() => {
    activeUserIdRef.current = currentUserId;

    if (!currentUserId) {
      if (abortControllerRef.current) {
        abortControllerRef.current.abort();
        abortControllerRef.current = null;
      }
      setDirectChats([]);
      directChatsRef.current = [];
      setNextCursor(null);
      setHasMore(false);
      setIsLoading(false);
      setError(null);
      return;
    }

    const controller = new AbortController();
    abortControllerRef.current = controller;

    async function fetchInitial() {
      setIsLoading(true);
      setError(null);

      try {
        const response = await conversationsApi.getConversations({
          limit: 50,
          signal: controller.signal,
        });

        if (activeUserIdRef.current !== currentUserId) return;

        const rawList = (response?.conversations || []).map(mapDtoToConversation);
        // Retain any in-memory temporary conversations created while fetch was in flight
        const inMemoryTemporary = directChatsRef.current.filter((c) => c.isTemporary);
        const merged = mergeConversations(inMemoryTemporary, rawList);

        directChatsRef.current = merged;
        setDirectChats(merged);
        setNextCursor(response?.page?.nextCursor || null);
        setHasMore(Boolean(response?.page?.nextCursor));
      } catch (err) {
        if (controller.signal.aborted || activeUserIdRef.current !== currentUserId) {
          return;
        }
        setError(err);
      } finally {
        if (activeUserIdRef.current === currentUserId) {
          setIsLoading(false);
        }
      }
    }

    fetchInitial();

    return () => {
      controller.abort();
    };
  }, [currentUserId]);

  /**
   * Adds or updates a known direct chat contact.
   * - If already present: updates contact's name and brings them to top.
   * - If new: creates an ephemeral conversation (isTemporary: true).
   */
  const addDirectChat = useCallback(
    ({ userId, name }) => {
      if (!userId || typeof userId !== 'string' || !name || typeof name !== 'string' || !currentUserId) {
        return;
      }

      const trimmedId = userId.trim();
      const trimmedName = name.trim();
      if (!trimmedId || !trimmedName) return;

      const current = directChatsRef.current;
      const existing = current.find((c) => c.userId === trimmedId);

      if (existing) {
        const updatedEntry = {
          ...existing,
          name: trimmedName || existing.name,
        };
        const filtered = current.filter((c) => c.userId !== trimmedId);
        const nextChats = [updatedEntry, ...filtered].sort(compareConversations);
        directChatsRef.current = nextChats;
        setDirectChats(nextChats);
        return;
      }

      const newEntry = {
        id: null,
        userId: trimmedId,
        name: trimmedName,
        lastMessage: null,
        lastMessageAt: null,
        lastMessageId: null,
        isTemporary: true,
        addedAt: new Date().toISOString(),
        createdAt: null,
      };

      const nextChats = [newEntry, ...current].sort(compareConversations);
      directChatsRef.current = nextChats;
      setDirectChats(nextChats);
    },
    [currentUserId]
  );

  /**
   * Looks up a known contact by userId.
   */
  const getDirectChat = useCallback(
    (userId) => {
      if (!userId || typeof userId !== 'string') return null;
      const trimmedId = userId.trim();
      return directChats.find((c) => c.userId === trimmedId) || null;
    },
    [directChats]
  );

  /**
   * Removes a contact from the local DM list.
   */
  const removeDirectChat = useCallback(
    (userId) => {
      if (!userId || typeof userId !== 'string' || !currentUserId) return;
      const trimmedId = userId.trim();
      if (!trimmedId) return;

      const current = directChatsRef.current;
      const nextChats = current.filter((c) => c.userId !== trimmedId);
      directChatsRef.current = nextChats;
      setDirectChats(nextChats);
    },
    [currentUserId]
  );

  /**
   * Updates a contact's latest activity (e.g. from incoming message or outbound ACK).
   * Compares incoming activity against existing activity using (normalizeIsoTimestamp, messageId).
   */
  const updateContactActivity = useCallback(
    (userId, { messageId, name, lastMessage, lastMessageAt } = {}) => {
      if (!userId || typeof userId !== 'string' || !currentUserId) return;
      const trimmedId = userId.trim();
      if (!trimmedId) return;

      const current = directChatsRef.current;
      const existing = current.find((c) => c.userId === trimmedId);

      const candidateActivity = {
        lastMessageAt: lastMessageAt || new Date().toISOString(),
        lastMessageId: messageId || null,
      };

      // Guard: only overwrite message details if candidate is newer or equal
      const shouldUpdateMessage = !existing || isActivityNewer(candidateActivity, existing);

      const resolvedName =
        (name && typeof name === 'string' && name.trim()) ||
        existing?.name ||
        `User (${trimmedId.slice(0, 8)})`;
      const resolvedAddedAt = existing?.addedAt || new Date().toISOString();

      const updatedEntry = {
        id: existing?.id || null,
        userId: trimmedId,
        name: resolvedName,
        addedAt: resolvedAddedAt,
        createdAt: existing?.createdAt || null,
        isTemporary: false,
        lastMessage: shouldUpdateMessage ? (lastMessage ?? existing?.lastMessage ?? null) : existing?.lastMessage,
        lastMessageAt: shouldUpdateMessage ? candidateActivity.lastMessageAt : existing?.lastMessageAt,
        lastMessageId: shouldUpdateMessage ? candidateActivity.lastMessageId : existing?.lastMessageId,
      };

      const filtered = current.filter((c) => c.userId !== trimmedId);
      const nextChats = [updatedEntry, ...filtered].sort(compareConversations);
      directChatsRef.current = nextChats;
      setDirectChats(nextChats);
    },
    [currentUserId]
  );

  /**
   * Loads the next page of conversations using keyset cursor.
   */
  const loadMoreConversations = useCallback(async () => {
    if (!nextCursor || isLoadingMore || !currentUserId) return;

    setIsLoadingMore(true);
    const controller = new AbortController();

    try {
      const response = await conversationsApi.getConversations({
        limit: 50,
        cursor: nextCursor,
        signal: controller.signal,
      });

      if (activeUserIdRef.current !== currentUserId) return;

      const pageItems = (response?.conversations || []).map(mapDtoToConversation);
      const current = directChatsRef.current;
      const merged = mergeConversations(current, pageItems);

      directChatsRef.current = merged;
      setDirectChats(merged);
      setNextCursor(response?.page?.nextCursor || null);
      setHasMore(Boolean(response?.page?.nextCursor));
    } catch (err) {
      if (controller.signal.aborted || activeUserIdRef.current !== currentUserId) {
        return;
      }
    } finally {
      if (activeUserIdRef.current === currentUserId) {
        setIsLoadingMore(false);
      }
    }
  }, [nextCursor, isLoadingMore, currentUserId]);

  /**
   * Refreshes the conversation list while preserving active in-memory state.
   */
  const refreshConversations = useCallback(async () => {
    if (!currentUserId) return;

    setIsLoading(true);
    setError(null);
    const controller = new AbortController();

    try {
      const response = await conversationsApi.getConversations({
        limit: 50,
        signal: controller.signal,
      });

      if (activeUserIdRef.current !== currentUserId) return;

      const rawList = (response?.conversations || []).map(mapDtoToConversation);
      const current = directChatsRef.current;
      const merged = mergeConversations(current, rawList);

      directChatsRef.current = merged;
      setDirectChats(merged);
      setNextCursor(response?.page?.nextCursor || null);
      setHasMore(Boolean(response?.page?.nextCursor));
    } catch (err) {
      if (controller.signal.aborted || activeUserIdRef.current !== currentUserId) {
        return;
      }
      setError(err);
    } finally {
      if (activeUserIdRef.current === currentUserId) {
        setIsLoading(false);
      }
    }
  }, [currentUserId]);

  // Global WebSocket listener for inbound direct messages (receive_message)
  const { subscribe } = useWebSocket();

  useEffect(() => {
    if (!subscribe) return;
    const unsubscribe = subscribe('receive_message', (payload) => {
      if (!payload?.from) return;
      updateContactActivity(payload.from, {
        messageId: payload.id,
        name: payload.name,
        lastMessage: payload.content,
        lastMessageAt: payload.createdAt,
      });
    });
    return unsubscribe;
  }, [subscribe, updateContactActivity]);

  useEffect(() => {
    if (!subscribe) return;
    const unsubscribe = subscribe('reconnected', () => {
      refreshConversations();
    });
    return unsubscribe;
  }, [subscribe, refreshConversations]);

  const value = useMemo(
    () => ({
      directChats,
      isLoading,
      isLoadingMore,
      error,
      hasMore,
      nextCursor,
      addDirectChat,
      getDirectChat,
      removeDirectChat,
      updateContactActivity,
      loadMoreConversations,
      refreshConversations,
    }),
    [
      directChats,
      isLoading,
      isLoadingMore,
      error,
      hasMore,
      nextCursor,
      addDirectChat,
      getDirectChat,
      removeDirectChat,
      updateContactActivity,
      loadMoreConversations,
      refreshConversations,
    ]
  );

  return <DirectChatContext.Provider value={value}>{children}</DirectChatContext.Provider>;
}

export default DirectChatProvider;
