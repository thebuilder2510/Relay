import React, { createContext, useState, useEffect, useRef, useCallback, useMemo } from 'react';
import { useAuth } from '../hooks/useAuth';
import { useWebSocket } from '../hooks/useWebSocket';
import { getStoredDirectChats, saveStoredDirectChats } from '../utils/storage';

export const DirectChatContext = createContext(null);

/**
 * DirectChatProvider
 *
 * Manages the local DM index (known direct message contacts).
 * Strictly scoped to the authenticated user ID.
 * Hydrates from and persists to localStorage via defensive storage utility.
 */
export function DirectChatProvider({ children }) {
  const { user } = useAuth();
  const currentUserId = user?.id;

  const [directChats, setDirectChats] = useState(() => {
    if (!currentUserId) return [];
    return getStoredDirectChats(currentUserId);
  });

  // Mutable ref to guarantee access to the latest contact list without stale closures
  const directChatsRef = useRef(directChats);
  directChatsRef.current = directChats;

  // Re-hydrate or reset when the authenticated user changes
  useEffect(() => {
    if (!currentUserId) {
      setDirectChats([]);
      directChatsRef.current = [];
      return;
    }
    const loaded = getStoredDirectChats(currentUserId);
    setDirectChats(loaded);
    directChatsRef.current = loaded;
  }, [currentUserId]);

  /**
   * Adds or updates a known direct chat contact.
   * - If already present: updates the contact's name with newer information
   *   and brings them to the top of the list.
   * - If new: prepends the contact to the top.
   * - State updaters remain pure (no storage side-effects inside setState).
   * - Storage persistence executes cleanly outside the updater, preventing duplicate
   *   writes under React StrictMode.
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
      const filtered = current.filter((c) => c.userId !== trimmedId);

      const existing = current.find((c) => c.userId === trimmedId);
      const updatedEntry = {
        userId: trimmedId,
        name: trimmedName,
        addedAt: existing?.addedAt || new Date().toISOString(),
        ...(existing?.lastMessage ? { lastMessage: existing.lastMessage } : {}),
        ...(existing?.lastMessageAt ? { lastMessageAt: existing.lastMessageAt } : {}),
      };

      const nextChats = [updatedEntry, ...filtered];
      directChatsRef.current = nextChats;

      // 1. Pure React state update
      setDirectChats(nextChats);

      // 2. Storage persistence outside state updater (safe for React StrictMode)
      saveStoredDirectChats(currentUserId, nextChats);
    },
    [currentUserId]
  );

  /**
   * Looks up a known contact by userId with ID normalization.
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
   * Removes a contact from the local DM index with ID normalization.
   */
  const removeDirectChat = useCallback(
    (userId) => {
      if (!userId || typeof userId !== 'string' || !currentUserId) return;
      const trimmedId = userId.trim();
      if (!trimmedId) return;

      const current = directChatsRef.current;
      const nextChats = current.filter((c) => c.userId !== trimmedId);
      directChatsRef.current = nextChats;

      // 1. Pure React state update
      setDirectChats(nextChats);

      // 2. Storage persistence outside state updater (safe for React StrictMode)
      saveStoredDirectChats(currentUserId, nextChats);
    },
    [currentUserId]
  );

  /**
   * Updates a contact's latest activity (e.g. from incoming message or outbound ACK)
   * and bumps them to the top of the conversation list.
   */
  const updateContactActivity = useCallback(
    (userId, { name, lastMessage, lastMessageAt } = {}) => {
      if (!userId || typeof userId !== 'string' || !currentUserId) return;
      const trimmedId = userId.trim();
      if (!trimmedId) return;

      const current = directChatsRef.current;
      const existing = current.find((c) => c.userId === trimmedId);
      const filtered = current.filter((c) => c.userId !== trimmedId);

      const resolvedName =
        (name && typeof name === 'string' && name.trim()) ||
        existing?.name ||
        `User (${trimmedId.slice(0, 8)})`;
      const resolvedAddedAt = existing?.addedAt || new Date().toISOString();
      const resolvedActivityAt = lastMessageAt || new Date().toISOString();

      const updatedEntry = {
        userId: trimmedId,
        name: resolvedName,
        addedAt: resolvedAddedAt,
        lastMessage: lastMessage || existing?.lastMessage,
        lastMessageAt: resolvedActivityAt,
      };

      const nextChats = [updatedEntry, ...filtered];
      directChatsRef.current = nextChats;

      setDirectChats(nextChats);
      saveStoredDirectChats(currentUserId, nextChats);
    },
    [currentUserId]
  );

  // Global WebSocket listener for inbound direct messages (receive_message)
  const { subscribe } = useWebSocket();

  useEffect(() => {
    if (!subscribe) return;
    const unsubscribe = subscribe('receive_message', (payload) => {
      if (!payload?.from) return;
      updateContactActivity(payload.from, {
        name: payload.name,
        lastMessage: payload.content,
        lastMessageAt: payload.createdAt,
      });
    });
    return unsubscribe;
  }, [subscribe, updateContactActivity]);

  const value = useMemo(
    () => ({
      directChats,
      addDirectChat,
      getDirectChat,
      removeDirectChat,
      updateContactActivity,
    }),
    [directChats, addDirectChat, getDirectChat, removeDirectChat, updateContactActivity]
  );

  return <DirectChatContext.Provider value={value}>{children}</DirectChatContext.Provider>;
}

export default DirectChatProvider;
