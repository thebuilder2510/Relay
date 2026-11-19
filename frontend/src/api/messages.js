import apiClient from './client';

/**
 * Direct Message History API Service
 * Encapsulates REST calls to GET /api/v1/messages
 */
export const messagesApi = {
  /**
   * Retrieves paginated direct message history between the authenticated user
   * and the target user.
   *
   * @param {Object} params
   * @param {string} params.userId - Target participant UUID (required)
   * @param {number} [params.limit=50] - Number of messages to return (1-100)
   * @param {string} [params.before] - Opaque keyset cursor for backward pagination
   * @param {AbortSignal} [params.signal] - AbortSignal for request cancellation
   * @returns {Promise<{ messages: Array<{ id: string, senderId: string, receiverId: string, content: string, createdAt: string, deliveredAt: string|null, readAt: string|null }>, page: { limit: number, hasMore: boolean, nextBefore: string|null } }>}
   */
  async getDirectMessages({ userId, limit = 50, before, signal } = {}) {
    if (!userId || typeof userId !== 'string' || !userId.trim()) {
      throw new Error('userId is required to fetch direct message history');
    }

    const params = {
      userId: userId.trim(),
    };

    if (limit && Number.isInteger(limit) && limit >= 1 && limit <= 100) {
      params.limit = limit;
    }

    // Pass opaque cursor without parsing or synthesis
    if (before && typeof before === 'string' && before.trim().length > 0) {
      params.before = before.trim();
    }

    return apiClient.get('/messages', {
      params,
      signal,
    });
  },
};

export default messagesApi;
