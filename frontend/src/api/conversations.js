import apiClient from './client';

/**
 * Direct Conversations API Service
 * Encapsulates REST calls to GET /api/v1/conversations
 */
export const conversationsApi = {
  /**
   * Retrieves paginated direct conversations for the authenticated user.
   *
   * @param {Object} [params]
   * @param {number} [params.limit=50] - Number of conversations to return (1-100)
   * @param {string} [params.cursor] - Keyset pagination cursor
   * @param {AbortSignal} [params.signal] - AbortSignal for request cancellation
   * @returns {Promise<{ conversations: Array<{ id: string, otherParticipant: { id: string, name: string }, lastMessage: { id: string, senderId: string, content: string, createdAt: string }, lastMessageAt: string, createdAt: string, updatedAt: string }>, page: { limit: number, nextCursor: string|null } }>}
   */
  async getConversations({ limit = 50, cursor, signal } = {}) {
    const params = {};

    if (limit && Number.isInteger(limit) && limit >= 1 && limit <= 100) {
      params.limit = limit;
    }

    if (cursor && typeof cursor === 'string' && cursor.trim().length > 0) {
      params.cursor = cursor.trim();
    }

    return apiClient.get('/conversations', {
      params,
      signal,
    });
  },
};

export default conversationsApi;
