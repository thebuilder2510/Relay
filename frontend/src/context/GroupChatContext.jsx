import React, { createContext, useState, useEffect, useRef, useCallback, useMemo } from 'react';
import { useAuth } from '../hooks/useAuth';
import { useWebSocket } from '../hooks/useWebSocket';
import { groupsApi } from '../api/groups';
import { normalizeIsoTimestamp } from '../hooks/useDirectMessages';
import { compareUuid } from './DirectChatContext';

export const GroupChatContext = createContext(null);

/**
 * Compares two activity entries chronologically using normalized timestamps and UUID tie-breaking.
 *
 * @param {Object} a - { lastMessageAt, lastMessageId }
 * @param {Object} b - { lastMessageAt, lastMessageId }
 * @returns {number} positive if a is newer than b, negative if older, 0 if equal
 */
export function compareGroupActivity(a, b) {
  if (!a?.lastMessageAt && !b?.lastMessageAt) return 0;
  if (a?.lastMessageAt && !b?.lastMessageAt) return 1;
  if (!a?.lastMessageAt && b?.lastMessageAt) return -1;

  const normA = normalizeIsoTimestamp(a.lastMessageAt);
  const normB = normalizeIsoTimestamp(b.lastMessageAt);
  const timeDiff = normA.localeCompare(normB);
  if (timeDiff !== 0) return timeDiff;

  return compareUuid(a.lastMessageId, b.lastMessageId);
}

/**
 * Sorts two group objects descending (most recently active on top).
 *
 * @param {Object} a
 * @param {Object} b
 * @returns {number}
 */
export function compareGroups(a, b) {
  const actDiff = compareGroupActivity(b, a);
  if (actDiff !== 0) return actDiff;
  return compareUuid(b.id, a.id);
}

/**
 * Maps a backend Group DTO to the frontend group state model.
 *
 * @param {Object} dto - { id, name, role }
 * @param {Object} [existing] - Existing group in state
 * @returns {Object}
 */
export function mapDtoToGroup(dto, existing = null) {
  if (!dto) return null;
  return {
    id: dto.id,
    name: dto.name,
    role: dto.role || 'MEMBER',
    lastMessage: existing?.lastMessage || null,
    lastMessageAt: existing?.lastMessageAt || null,
    lastMessageId: existing?.lastMessageId || null,
    isGroup: true,
  };
}

/**
 * GroupChatProvider
 *
 * Manages group conversations, membership cache, and real-time group message indexing.
 */
export function GroupChatProvider({ children }) {
  const { user } = useAuth();
  const currentUserId = user?.id;
  const { subscribe } = useWebSocket();

  const [groups, setGroups] = useState([]);
  const [isLoading, setIsLoading] = useState(Boolean(currentUserId));
  const [error, setError] = useState(null);

  // Group directory and member details cache: groupId -> { group, fetchedAt }
  const groupDetailsCacheRef = useRef(new Map());
  // Member name cache: `${groupId}:${userId}` -> name
  const memberNameCacheRef = useRef(new Map());

  const groupsRef = useRef(groups);
  groupsRef.current = groups;

  const activeUserIdRef = useRef(currentUserId);
  const abortControllerRef = useRef(null);

  /**
   * Fetches groups for the currently authenticated user.
   */
  const refreshGroups = useCallback(async () => {
    if (!currentUserId) {
      setGroups([]);
      groupsRef.current = [];
      setIsLoading(false);
      return;
    }

    if (abortControllerRef.current) {
      abortControllerRef.current.abort();
    }
    const controller = new AbortController();
    abortControllerRef.current = controller;

    setIsLoading(true);
    setError(null);

    try {
      const response = await groupsApi.listGroups({ signal: controller.signal });
      if (activeUserIdRef.current !== currentUserId) return;

      const rawList = response?.groups || [];
      const current = groupsRef.current;
      const currentMap = new Map(current.map((g) => [g.id, g]));

      const mapped = rawList.map((dto) => mapDtoToGroup(dto, currentMap.get(dto.id)));
      const sorted = mapped.sort(compareGroups);

      groupsRef.current = sorted;
      setGroups(sorted);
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

  // Initial fetch upon authentication change
  useEffect(() => {
    activeUserIdRef.current = currentUserId;
    groupDetailsCacheRef.current.clear();
    memberNameCacheRef.current.clear();

    if (!currentUserId) {
      setGroups([]);
      groupsRef.current = [];
      setIsLoading(false);
      setError(null);
      return;
    }

    refreshGroups();

    return () => {
      if (abortControllerRef.current) {
        abortControllerRef.current.abort();
      }
    };
  }, [currentUserId, refreshGroups]);

  /**
   * Subscribes to live incoming group messages to update sidebar activity and member cache.
   */
  useEffect(() => {
    if (!subscribe) return;

    const unsubscribe = subscribe('receive_group_message', (payload) => {
      if (!payload?.groupId) return;

      const { id, groupId, groupName, from, name, content, createdAt } = payload;

      // Cache member name for future display
      if (from && name) {
        memberNameCacheRef.current.set(`${groupId}:${from}`, name);
      }

      setGroups((prev) => {
        const existing = prev.find((g) => g.id === groupId);
        let updatedEntry;

        if (existing) {
          updatedEntry = {
            ...existing,
            name: groupName || existing.name,
            lastMessage: content,
            lastMessageAt: createdAt,
            lastMessageId: id,
          };
        } else {
          // Group wasn't in list; fetch details in background or add provisional entry
          updatedEntry = {
            id: groupId,
            name: groupName || `Group (${groupId.slice(0, 8)})`,
            role: 'MEMBER',
            lastMessage: content,
            lastMessageAt: createdAt,
            lastMessageId: id,
            isGroup: true,
          };
        }

        const filtered = prev.filter((g) => g.id !== groupId);
        const next = [updatedEntry, ...filtered].sort(compareGroups);
        groupsRef.current = next;
        return next;
      });
    });

    const unsubscribeReconnected = subscribe('reconnected', () => {
      refreshGroups();
    });

    return () => {
      unsubscribe();
      unsubscribeReconnected();
    };
  }, [subscribe, refreshGroups]);

  /**
   * Retrieves group metadata and member list with cache.
   *
   * @param {string} groupId
   * @param {boolean} [forceRefresh=false]
   * @returns {Promise<{ id: string, name: string, members: Array<{ userId: string, name: string, role: string }> }>}
   */
  const getGroupDetails = useCallback(async (groupId, forceRefresh = false) => {
    if (!groupId) return null;

    if (!forceRefresh && groupDetailsCacheRef.current.has(groupId)) {
      return groupDetailsCacheRef.current.get(groupId);
    }

    const res = await groupsApi.getGroupDetails(groupId);
    const groupData = res?.group;

    if (groupData) {
      groupDetailsCacheRef.current.set(groupId, groupData);

      // Populate member name cache
      if (Array.isArray(groupData.members)) {
        for (const m of groupData.members) {
          if (m.userId && m.name) {
            memberNameCacheRef.current.set(`${groupId}:${m.userId}`, m.name);
          }
        }
      }

      // Update name in groups list if changed
      setGroups((prev) =>
        prev.map((g) => (g.id === groupId ? { ...g, name: groupData.name } : g))
      );
    }

    return groupData;
  }, []);

  /**
   * Looks up a cached member display name by groupId and userId.
   *
   * @param {string} groupId
   * @param {string} userId
   * @returns {string|null}
   */
  const getMemberName = useCallback((groupId, userId) => {
    if (!groupId || !userId) return null;
    return memberNameCacheRef.current.get(`${groupId}:${userId}`) || null;
  }, []);

  /**
   * Creates a new group and refreshes group list.
   */
  const createGroup = useCallback(
    async ({ name, memberIds = [] }) => {
      const res = await groupsApi.createGroup({ name, memberIds });
      await refreshGroups();
      return res?.group;
    },
    [refreshGroups]
  );

  /**
   * Adds a member to a group and updates cache.
   */
  const addMember = useCallback(
    async ({ groupId, userId }) => {
      const res = await groupsApi.addMember({ groupId, userId });
      await getGroupDetails(groupId, true);
      return res;
    },
    [getGroupDetails]
  );

  /**
   * Removes a member from a group (or leaves the group).
   */
  const removeMember = useCallback(
    async ({ groupId, userId }) => {
      await groupsApi.removeMember({ groupId, userId });
      if (userId === currentUserId) {
        // Current user left the group; remove from local state
        setGroups((prev) => prev.filter((g) => g.id !== groupId));
        groupDetailsCacheRef.current.delete(groupId);
      } else {
        await getGroupDetails(groupId, true);
      }
    },
    [currentUserId, getGroupDetails]
  );

  /**
   * Updates a member's role (ADMIN or MEMBER).
   */
  const updateMemberRole = useCallback(
    async ({ groupId, userId, role }) => {
      const res = await groupsApi.updateMemberRole({ groupId, userId, role });
      if (userId === currentUserId) {
        // Update current user's role in local groups list
        setGroups((prev) =>
          prev.map((g) => (g.id === groupId ? { ...g, role } : g))
        );
      }
      await getGroupDetails(groupId, true);
      return res?.member;
    },
    [currentUserId, getGroupDetails]
  );

  /**
   * Deletes a group permanently.
   */
  const deleteGroup = useCallback(
    async (groupId) => {
      await groupsApi.deleteGroup(groupId);
      setGroups((prev) => prev.filter((g) => g.id !== groupId));
      groupDetailsCacheRef.current.delete(groupId);
    },
    []
  );

  /**
   * Looks up a group from local state by ID.
   */
  const getGroup = useCallback(
    (groupId) => {
      if (!groupId) return null;
      return groups.find((g) => g.id === groupId) || null;
    },
    [groups]
  );

  /**
   * Updates a group's latest activity preview monotonically.
   * Never overwrites newer activity with older timestamps or lower UUID tie-breakers.
   *
   * @param {string} groupId - Group UUID
   * @param {Object} activity - { messageId, lastMessage, lastMessageAt }
   */
  const updateGroupActivity = useCallback(
    (groupId, { messageId, lastMessage, lastMessageAt } = {}) => {
      if (!groupId || typeof groupId !== 'string' || !currentUserId) return;
      const trimmedId = groupId.trim();
      if (!trimmedId) return;

      const candidateActivity = {
        lastMessageAt: lastMessageAt || new Date().toISOString(),
        lastMessageId: messageId || null,
      };

      setGroups((prev) => {
        const existing = prev.find((g) => g.id === trimmedId);

        // Guard: only overwrite message details if candidate is newer or equal
        if (existing && existing.lastMessageAt) {
          const isNewerOrEqual = compareGroupActivity(candidateActivity, existing) >= 0;
          if (!isNewerOrEqual) {
            return prev;
          }
        }

        let updatedEntry;
        if (existing) {
          updatedEntry = {
            ...existing,
            lastMessage: lastMessage !== undefined ? lastMessage : existing.lastMessage,
            lastMessageAt: candidateActivity.lastMessageAt,
            lastMessageId: candidateActivity.lastMessageId,
          };
        } else {
          updatedEntry = {
            id: trimmedId,
            name: `Group (${trimmedId.slice(0, 8)})`,
            role: 'MEMBER',
            lastMessage: lastMessage || null,
            lastMessageAt: candidateActivity.lastMessageAt,
            lastMessageId: candidateActivity.lastMessageId,
            isGroup: true,
          };
        }

        const filtered = prev.filter((g) => g.id !== trimmedId);
        const next = [updatedEntry, ...filtered].sort(compareGroups);
        groupsRef.current = next;
        return next;
      });
    },
    [currentUserId]
  );

  const value = useMemo(
    () => ({
      groups,
      isLoading,
      error,
      refreshGroups,
      getGroup,
      getGroupDetails,
      getMemberName,
      createGroup,
      addMember,
      removeMember,
      updateMemberRole,
      deleteGroup,
      updateGroupActivity,
    }),
    [
      groups,
      isLoading,
      error,
      refreshGroups,
      getGroup,
      getGroupDetails,
      getMemberName,
      createGroup,
      addMember,
      removeMember,
      updateMemberRole,
      deleteGroup,
      updateGroupActivity,
    ]
  );

  return <GroupChatContext.Provider value={value}>{children}</GroupChatContext.Provider>;
}

export default GroupChatProvider;
