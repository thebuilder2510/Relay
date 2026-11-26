import React, { createContext, useState, useEffect, useRef, useCallback } from 'react';
import { useAuth } from '../hooks/useAuth';
import { useWebSocket } from '../hooks/useWebSocket';

export const PresenceContext = createContext(null);

/**
 * PresenceProvider
 *
 * Tracks global user presence (online/offline) from WebSocket events.
 * Implements:
 * - Delta buffering for online/offline frames arriving before the online_users snapshot.
 * - Stale snapshot and duplicate snapshot suppression.
 * - Connection-generation isolation (frames from closed or obsolete sockets are discarded).
 * - Authenticated session-generation isolation across account switches.
 */
export function PresenceProvider({ children }) {
  const { user } = useAuth();
  const currentUserId = user?.id;
  const { subscribe, connectionGen } = useWebSocket();

  const [onlineUserIds, setOnlineUserIds] = useState(() => new Set());

  // Connection & Session generation references
  const sessionGenRef = useRef(0);
  const activeUserIdRef = useRef(currentUserId);
  const connectionGenRef = useRef(connectionGen);
  connectionGenRef.current = connectionGen;

  // Snapshot and delta ordering refs
  const hasSnapshotRef = useRef(false);
  const pendingDeltasRef = useRef([]);

  // Account switch isolation
  useEffect(() => {
    if (activeUserIdRef.current !== currentUserId) {
      activeUserIdRef.current = currentUserId;
      sessionGenRef.current++;
      hasSnapshotRef.current = false;
      pendingDeltasRef.current = [];
      setOnlineUserIds(new Set());
    }
  }, [currentUserId]);

  // Connection generation reset lifecycle
  useEffect(() => {
    // When connection drops or a new socket connects, flush stale state
    hasSnapshotRef.current = false;
    pendingDeltasRef.current = [];
    setOnlineUserIds(new Set());
  }, [connectionGen]);

  // WebSocket event subscriptions
  useEffect(() => {
    // 1. Initial snapshot: online_users
    const unsubscribeSnapshot = subscribe('online_users', (payload, requestId, meta) => {
      // Validate active connection and session generation
      if (
        !meta ||
        meta.connectionGen !== connectionGenRef.current ||
        meta.sessionGen !== sessionGenRef.current ||
        connectionGenRef.current === null
      ) {
        return; // Stale or closed socket event; discard
      }

      // Late or duplicate snapshot suppression: do not regress active state
      if (hasSnapshotRef.current) {
        return;
      }

      hasSnapshotRef.current = true;
      const initialUsers = Array.isArray(payload?.users) ? payload.users : [];
      const nextSet = new Set(initialUsers);

      // Replay deltas buffered before snapshot arrived
      for (const delta of pendingDeltasRef.current) {
        if (delta.type === 'online') {
          nextSet.add(delta.userId);
        } else if (delta.type === 'offline') {
          nextSet.delete(delta.userId);
        }
      }
      pendingDeltasRef.current = [];

      setOnlineUserIds(nextSet);
    });

    // 2. Real-time transition: online
    const unsubscribeOnline = subscribe('online', (payload, requestId, meta) => {
      if (
        !meta ||
        meta.connectionGen !== connectionGenRef.current ||
        meta.sessionGen !== sessionGenRef.current ||
        connectionGenRef.current === null
      ) {
        return;
      }

      const userId = payload?.userId;
      if (!userId) return;

      if (!hasSnapshotRef.current) {
        pendingDeltasRef.current.push({ type: 'online', userId });
        return;
      }

      setOnlineUserIds((prev) => {
        if (prev.has(userId)) return prev;
        const next = new Set(prev);
        next.add(userId);
        return next;
      });
    });

    // 3. Real-time transition: offline
    const unsubscribeOffline = subscribe('offline', (payload, requestId, meta) => {
      if (
        !meta ||
        meta.connectionGen !== connectionGenRef.current ||
        meta.sessionGen !== sessionGenRef.current ||
        connectionGenRef.current === null
      ) {
        return;
      }

      const userId = payload?.userId;
      if (!userId) return;

      if (!hasSnapshotRef.current) {
        pendingDeltasRef.current.push({ type: 'offline', userId });
        return;
      }

      setOnlineUserIds((prev) => {
        if (!prev.has(userId)) return prev;
        const next = new Set(prev);
        next.delete(userId);
        return next;
      });
    });

    return () => {
      unsubscribeSnapshot();
      unsubscribeOnline();
      unsubscribeOffline();
    };
  }, [subscribe]);

  const isUserOnline = useCallback(
    (userId) => {
      if (!userId) return false;
      return onlineUserIds.has(userId);
    },
    [onlineUserIds]
  );

  const value = {
    isUserOnline,
    onlineUserIds,
    onlineCount: onlineUserIds.size,
  };

  return <PresenceContext.Provider value={value}>{children}</PresenceContext.Provider>;
}

export default PresenceProvider;
