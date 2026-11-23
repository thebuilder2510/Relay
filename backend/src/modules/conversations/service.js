import { conversationsRepository } from './repository.js';
import { formatConversationDto } from './dtos.js';
import { decodeCursor, encodeCursor } from '../../core/utils/pagination.js';

export const conversationsService = {
  /**
   * List direct conversations for the authenticated user with keyset pagination.
   *
   * @param {Object} params
   * @param {string} params.userId - Authenticated user UUID
   * @param {number} params.limit - Limit of items to return (1-100)
   * @param {string} [params.cursor] - Keyset cursor
   * @returns {Promise<{ conversations: Array<Object>, page: { limit: number, nextCursor: string|null } }>}
   */
  async listConversations({ userId, limit, cursor }) {
    let decodedCursor = null;
    if (cursor) {
      decodedCursor = decodeCursor(cursor);
    }

    const rows = await conversationsRepository.listConversations({
      userId,
      limit,
      cursor: decodedCursor,
    });

    const hasNextPage = rows.length > limit;
    const items = hasNextPage ? rows.slice(0, limit) : rows;

    let nextCursor = null;
    if (hasNextPage && items.length > 0) {
      const lastItem = items[items.length - 1];
      nextCursor = encodeCursor({
        createdAt: lastItem.cursor_last_message_at,
        id: lastItem.id,
      });
    }

    return {
      conversations: items.map(formatConversationDto),
      page: {
        limit,
        nextCursor,
      },
    };
  },
};
