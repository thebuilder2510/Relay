import apiClient from './client';

/**
 * Group Management and Group Messaging API Service
 * Encapsulates REST calls to /api/v1/groups
 */
export const groupsApi = {
  /**
   * Retrieves all groups the authenticated user belongs to.
   *
   * @param {Object} [options]
   * @param {AbortSignal} [options.signal]
   * @returns {Promise<{ groups: Array<{ id: string, name: string, role: 'ADMIN' | 'MEMBER' }> }>}
   */
  async listGroups({ signal } = {}) {
    return apiClient.get('/groups', { signal });
  },

  /**
   * Retrieves group metadata and membership details.
   *
   * @param {string} groupId - Group UUID
   * @param {Object} [options]
   * @param {AbortSignal} [options.signal]
   * @returns {Promise<{ group: { id: string, name: string, members: Array<{ userId: string, name: string, role: 'ADMIN' | 'MEMBER' }> } }>}
   */
  async getGroupDetails(groupId, { signal } = {}) {
    if (!groupId || typeof groupId !== 'string' || !groupId.trim()) {
      throw new Error('groupId is required');
    }
    return apiClient.get(`/groups/${encodeURIComponent(groupId.trim())}`, { signal });
  },

  /**
   * Creates a new group.
   *
   * @param {Object} data
   * @param {string} data.name - Group name (1-100 characters)
   * @param {Array<string>} [data.memberIds] - Initial member user UUIDs (at most 100)
   * @param {Object} [options]
   * @param {AbortSignal} [options.signal]
   * @returns {Promise<{ group: { id: string, name: string, createdAt: string } }>}
   */
  async createGroup({ name, memberIds = [] }, { signal } = {}) {
    if (!name || typeof name !== 'string' || !name.trim()) {
      throw new Error('Group name is required');
    }
    return apiClient.post(
      '/groups',
      {
        name: name.trim(),
        memberIds: Array.isArray(memberIds) ? memberIds : [],
      },
      { signal }
    );
  },

  /**
   * Retrieves paginated group message history with keyset cursor pagination.
   *
   * @param {Object} params
   * @param {string} params.groupId - Group UUID (required)
   * @param {number} [params.limit=50] - Number of messages to return (1-100)
   * @param {string} [params.before] - Opaque keyset cursor for backward pagination
   * @param {AbortSignal} [params.signal] - AbortSignal for request cancellation
   * @returns {Promise<{ messages: Array<{ id: string, groupId: string, senderId: string, content: string, createdAt: string }>, page: { limit: number, hasMore: boolean, nextBefore: string|null } }>}
   */
  async getGroupMessages({ groupId, limit = 50, before, signal } = {}) {
    if (!groupId || typeof groupId !== 'string' || !groupId.trim()) {
      throw new Error('groupId is required to fetch group message history');
    }

    const params = {};
    if (limit && Number.isInteger(limit) && limit >= 1 && limit <= 100) {
      params.limit = limit;
    }
    if (before && typeof before === 'string' && before.trim().length > 0) {
      params.before = before.trim();
    }

    return apiClient.get(`/groups/${encodeURIComponent(groupId.trim())}/messages`, {
      params,
      signal,
    });
  },

  /**
   * Adds a user to a group. Caller must be an ADMIN of the group.
   *
   * @param {Object} params
   * @param {string} params.groupId - Group UUID
   * @param {string} params.userId - User UUID to add
   * @param {Object} [options]
   * @param {AbortSignal} [options.signal]
   * @returns {Promise<{ success: boolean }>}
   */
  async addMember({ groupId, userId }, { signal } = {}) {
    if (!groupId || !userId) {
      throw new Error('groupId and userId are required');
    }
    return apiClient.post(
      `/groups/${encodeURIComponent(groupId.trim())}/members`,
      { userId: userId.trim() },
      { signal }
    );
  },

  /**
   * Removes a member from a group (or leaves the group).
   *
   * @param {Object} params
   * @param {string} params.groupId - Group UUID
   * @param {string} params.userId - User UUID to remove
   * @param {Object} [options]
   * @param {AbortSignal} [options.signal]
   * @returns {Promise<void>}
   */
  async removeMember({ groupId, userId }, { signal } = {}) {
    if (!groupId || !userId) {
      throw new Error('groupId and userId are required');
    }
    return apiClient.delete(
      `/groups/${encodeURIComponent(groupId.trim())}/members/${encodeURIComponent(userId.trim())}`,
      { signal }
    );
  },

  /**
   * Updates a member's role in a group (ADMIN or MEMBER).
   *
   * @param {Object} params
   * @param {string} params.groupId - Group UUID
   * @param {string} params.userId - User UUID
   * @param {'ADMIN'|'MEMBER'} params.role - New role
   * @param {Object} [options]
   * @param {AbortSignal} [options.signal]
   * @returns {Promise<{ member: { userId: string, role: 'ADMIN' | 'MEMBER' } }>}
   */
  async updateMemberRole({ groupId, userId, role }, { signal } = {}) {
    if (!groupId || !userId || !role) {
      throw new Error('groupId, userId, and role are required');
    }
    return apiClient.patch(
      `/groups/${encodeURIComponent(groupId.trim())}/members/${encodeURIComponent(userId.trim())}`,
      { role },
      { signal }
    );
  },

  /**
   * Permanently deletes a group. Caller must be an ADMIN of the group.
   *
   * @param {string} groupId - Group UUID
   * @param {Object} [options]
   * @param {AbortSignal} [options.signal]
   * @returns {Promise<void>}
   */
  async deleteGroup(groupId, { signal } = {}) {
    if (!groupId || typeof groupId !== 'string' || !groupId.trim()) {
      throw new Error('groupId is required');
    }
    return apiClient.delete(`/groups/${encodeURIComponent(groupId.trim())}`, { signal });
  },
};

export default groupsApi;
