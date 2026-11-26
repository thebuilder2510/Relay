import React, { createContext, useState, useEffect, useRef, useCallback } from 'react';
import { useAuth } from '../hooks/useAuth';
import { useWebSocket } from '../hooks/useWebSocket';

export const TypingContext = createContext(null);

const THROTTLE_INTERVAL_MS = 2500;
const INACTIVITY_TIMEOUT_MS = 3000;
const DECAY_TIMEOUT_MS = 5000;

/**
 * TypingProvider
 *
 * Manages ephemeral direct and group typing indicators.
 * Implements:
 * - Outbound keystroke throttling (2.5s) and inactivity debounce (3.0s).
 * - Outbound inactivity timer reset on *every* keystroke (even throttled ones).
 * - Immediate stop_typing on submit, clear, navigation, or unmount.
 * - Inbound 5.0s ephemeral decay timers.
 * - Identity-agnostic UUID state (display names resolved by UI consuming GroupChatContext).
 * - Immediate typing clear upon receiving new messages.
 * - Full account switch and provider teardown isolation.
 */
export function TypingProvider({ children }) {
  const { user } = useAuth();
  const currentUserId = user?.id;
  const { subscribe, sendDirectTyping, sendGroupTyping } = useWebSocket();

  // Inbound state: user UUID -> timestamp
  const [directTypers, setDirectTypers] = useState(() => new Map());
  // Inbound state: groupId -> Map<userId, timestamp>
  const [groupTypers, setGroupTypers] = useState(() => new Map());

  // Generation and active user refs
  const sessionGenRef = useRef(0);
  const activeUserIdRef = useRef(currentUserId);

  // Inbound decay timer registries
  const directDecayTimersRef = useRef(new Map());
  const groupDecayTimersRef = useRef(new Map());

  // Outbound state refs
  const outboundInactivityTimerRef = useRef(null);
  const outboundStateRef = useRef({
    isTypingActive: false,
    lastSentAt: 0,
    targetId: null,
    isGroup: false,
  });

  // Account switch cleanup
  useEffect(() => {
    if (activeUserIdRef.current !== currentUserId) {
      activeUserIdRef.current = currentUserId;
      sessionGenRef.current++;

      // Clear outbound timer
      if (outboundInactivityTimerRef.current) {
        clearTimeout(outboundInactivityTimerRef.current);
        outboundInactivityTimerRef.current = null;
      }
      outboundStateRef.current = {
        isTypingActive: false,
        lastSentAt: 0,
        targetId: null,
        isGroup: false,
      };

      // Clear all inbound decay timers
      for (const timer of directDecayTimersRef.current.values()) {
        clearTimeout(timer);
      }
      directDecayTimersRef.current.clear();

      for (const timer of groupDecayTimersRef.current.values()) {
        clearTimeout(timer);
      }
      groupDecayTimersRef.current.clear();

      // Reset state
      setDirectTypers(new Map());
      setGroupTypers(new Map());
    }
  }, [currentUserId]);

  // Provider unmount cleanup
  useEffect(() => {
    return () => {
      sessionGenRef.current++;
      if (outboundInactivityTimerRef.current) {
        clearTimeout(outboundInactivityTimerRef.current);
      }
      for (const timer of directDecayTimersRef.current.values()) {
        clearTimeout(timer);
      }
      for (const timer of groupDecayTimersRef.current.values()) {
        clearTimeout(timer);
      }
    };
  }, []);

  // Outbound: Notify typing on keystroke
  const notifyTyping = useCallback(
    ({ isGroup, targetId }) => {
      if (!targetId || !currentUserId) return;

      // Check if target changed while typing to a previous target
      if (
        outboundStateRef.current.isTypingActive &&
        (outboundStateRef.current.targetId !== targetId || outboundStateRef.current.isGroup !== isGroup)
      ) {
        // Discontinue typing on previous target
        if (outboundStateRef.current.isGroup) {
          sendGroupTyping({ groupId: outboundStateRef.current.targetId, isTyping: false });
        } else {
          sendDirectTyping({ to: outboundStateRef.current.targetId, isTyping: false });
        }
        outboundStateRef.current.isTypingActive = false;
      }

      // CRITICAL: Unconditionally reset the 3-second inactivity timer on EVERY keystroke
      if (outboundInactivityTimerRef.current) {
        clearTimeout(outboundInactivityTimerRef.current);
      }
      outboundInactivityTimerRef.current = setTimeout(() => {
        outboundInactivityTimerRef.current = null;
        if (outboundStateRef.current.isTypingActive) {
          if (isGroup) {
            sendGroupTyping({ groupId: targetId, isTyping: false });
          } else {
            sendDirectTyping({ to: targetId, isTyping: false });
          }
          outboundStateRef.current.isTypingActive = false;
          outboundStateRef.current.targetId = null;
        }
      }, INACTIVITY_TIMEOUT_MS);

      // Check outbound throttle window
      const now = Date.now();
      if (!outboundStateRef.current.isTypingActive) {
        // First keystroke: dispatch immediately
        if (isGroup) {
          sendGroupTyping({ groupId: targetId, isTyping: true });
        } else {
          sendDirectTyping({ to: targetId, isTyping: true });
        }
        outboundStateRef.current = {
          isTypingActive: true,
          lastSentAt: now,
          targetId,
          isGroup,
        };
      } else if (now - outboundStateRef.current.lastSentAt >= THROTTLE_INTERVAL_MS) {
        // Throttle window expired: send refresh frame
        if (isGroup) {
          sendGroupTyping({ groupId: targetId, isTyping: true });
        } else {
          sendDirectTyping({ to: targetId, isTyping: true });
        }
        outboundStateRef.current.lastSentAt = now;
        outboundStateRef.current.targetId = targetId;
        outboundStateRef.current.isGroup = isGroup;
      }
      // If within throttle window: WebSocket frame is suppressed, but inactivity timer was reset above
    },
    [currentUserId, sendDirectTyping, sendGroupTyping]
  );

  // Outbound: Explicit stop typing (submit, empty composer, switch, blur)
  const notifyStopTyping = useCallback(
    ({ isGroup, targetId } = {}) => {
      if (outboundInactivityTimerRef.current) {
        clearTimeout(outboundInactivityTimerRef.current);
        outboundInactivityTimerRef.current = null;
      }

      if (outboundStateRef.current.isTypingActive) {
        const finalTarget = targetId || outboundStateRef.current.targetId;
        const finalIsGroup =
          typeof isGroup === 'boolean' ? isGroup : outboundStateRef.current.isGroup;

        if (finalTarget) {
          if (finalIsGroup) {
            sendGroupTyping({ groupId: finalTarget, isTyping: false });
          } else {
            sendDirectTyping({ to: finalTarget, isTyping: false });
          }
        }

        outboundStateRef.current.isTypingActive = false;
        outboundStateRef.current.targetId = null;
      }
    },
    [sendDirectTyping, sendGroupTyping]
  );

  // Inbound WebSocket Subscriptions
  useEffect(() => {
    // 1. Direct typing
    const unsubscribeTyping = subscribe('typing', (payload, requestId, meta) => {
      if (meta?.sessionGen !== undefined && meta.sessionGen !== sessionGenRef.current) {
        return;
      }
      const senderId = payload?.userId;
      if (!senderId || senderId === currentUserId) return;

      // Start or refresh 5s decay timer
      if (directDecayTimersRef.current.has(senderId)) {
        clearTimeout(directDecayTimersRef.current.get(senderId));
      }
      const timer = setTimeout(() => {
        directDecayTimersRef.current.delete(senderId);
        setDirectTypers((prev) => {
          if (!prev.has(senderId)) return prev;
          const next = new Map(prev);
          next.delete(senderId);
          return next;
        });
      }, DECAY_TIMEOUT_MS);

      directDecayTimersRef.current.set(senderId, timer);
      setDirectTypers((prev) => new Map(prev).set(senderId, Date.now()));
    });

    // 2. Direct stop_typing
    const unsubscribeStopTyping = subscribe('stop_typing', (payload, requestId, meta) => {
      if (meta?.sessionGen !== undefined && meta.sessionGen !== sessionGenRef.current) {
        return;
      }
      const senderId = payload?.userId;
      if (!senderId) return;

      if (directDecayTimersRef.current.has(senderId)) {
        clearTimeout(directDecayTimersRef.current.get(senderId));
        directDecayTimersRef.current.delete(senderId);
      }

      setDirectTypers((prev) => {
        if (!prev.has(senderId)) return prev;
        const next = new Map(prev);
        next.delete(senderId);
        return next;
      });
    });

    // 3. Group typing
    const unsubscribeGroupTyping = subscribe('group_typing', (payload, requestId, meta) => {
      if (meta?.sessionGen !== undefined && meta.sessionGen !== sessionGenRef.current) {
        return;
      }
      const { groupId, userId: senderId } = payload || {};
      if (!groupId || !senderId || senderId === currentUserId) return;

      const key = `${groupId}:${senderId}`;
      if (groupDecayTimersRef.current.has(key)) {
        clearTimeout(groupDecayTimersRef.current.get(key));
      }

      const timer = setTimeout(() => {
        groupDecayTimersRef.current.delete(key);
        setGroupTypers((prev) => {
          const groupMap = prev.get(groupId);
          if (!groupMap || !groupMap.has(senderId)) return prev;
          const nextGroupMap = new Map(groupMap);
          nextGroupMap.delete(senderId);
          const next = new Map(prev);
          if (nextGroupMap.size === 0) {
            next.delete(groupId);
          } else {
            next.set(groupId, nextGroupMap);
          }
          return next;
        });
      }, DECAY_TIMEOUT_MS);

      groupDecayTimersRef.current.set(key, timer);
      setGroupTypers((prev) => {
        const next = new Map(prev);
        const groupMap = new Map(prev.get(groupId) || []);
        groupMap.set(senderId, Date.now());
        next.set(groupId, groupMap);
        return next;
      });
    });

    // 4. Group stop_typing
    const unsubscribeGroupStopTyping = subscribe('group_stop_typing', (payload, requestId, meta) => {
      if (meta?.sessionGen !== undefined && meta.sessionGen !== sessionGenRef.current) {
        return;
      }
      const { groupId, userId: senderId } = payload || {};
      if (!groupId || !senderId) return;

      const key = `${groupId}:${senderId}`;
      if (groupDecayTimersRef.current.has(key)) {
        clearTimeout(groupDecayTimersRef.current.get(key));
        groupDecayTimersRef.current.delete(key);
      }

      setGroupTypers((prev) => {
        const groupMap = prev.get(groupId);
        if (!groupMap || !groupMap.has(senderId)) return prev;
        const nextGroupMap = new Map(groupMap);
        nextGroupMap.delete(senderId);
        const next = new Map(prev);
        if (nextGroupMap.size === 0) {
          next.delete(groupId);
        } else {
          next.set(groupId, nextGroupMap);
        }
        return next;
      });
    });

    // 5. Message received: immediately cancel sender's typing indicator
    const unsubscribeReceiveMessage = subscribe('receive_message', (payload) => {
      const senderId = payload?.from;
      if (!senderId) return;
      if (directDecayTimersRef.current.has(senderId)) {
        clearTimeout(directDecayTimersRef.current.get(senderId));
        directDecayTimersRef.current.delete(senderId);
      }
      setDirectTypers((prev) => {
        if (!prev.has(senderId)) return prev;
        const next = new Map(prev);
        next.delete(senderId);
        return next;
      });
    });

    // 6. Group message received: immediately cancel sender's group typing indicator
    const unsubscribeReceiveGroupMessage = subscribe('receive_group_message', (payload) => {
      const { groupId, from: senderId } = payload || {};
      if (!groupId || !senderId) return;
      const key = `${groupId}:${senderId}`;
      if (groupDecayTimersRef.current.has(key)) {
        clearTimeout(groupDecayTimersRef.current.get(key));
        groupDecayTimersRef.current.delete(key);
      }
      setGroupTypers((prev) => {
        const groupMap = prev.get(groupId);
        if (!groupMap || !groupMap.has(senderId)) return prev;
        const nextGroupMap = new Map(groupMap);
        nextGroupMap.delete(senderId);
        const next = new Map(prev);
        if (nextGroupMap.size === 0) {
          next.delete(groupId);
        } else {
          next.set(groupId, nextGroupMap);
        }
        return next;
      });
    });

    return () => {
      unsubscribeTyping();
      unsubscribeStopTyping();
      unsubscribeGroupTyping();
      unsubscribeGroupStopTyping();
      unsubscribeReceiveMessage();
      unsubscribeReceiveGroupMessage();
    };
  }, [subscribe, currentUserId]);

  const isDirectUserTyping = useCallback(
    (userId) => {
      if (!userId) return false;
      return directTypers.has(userId);
    },
    [directTypers]
  );

  const getGroupTypingUserIds = useCallback(
    (groupId) => {
      if (!groupId) return [];
      const groupMap = groupTypers.get(groupId);
      return groupMap ? Array.from(groupMap.keys()) : [];
    },
    [groupTypers]
  );

  const value = {
    isDirectUserTyping,
    getGroupTypingUserIds,
    notifyTyping,
    notifyStopTyping,
  };

  return <TypingContext.Provider value={value}>{children}</TypingContext.Provider>;
}

export default TypingProvider;
