import { usersRepository } from './repository.js';
import { formatUserDirectoryItem } from './dtos.js';
import { decodeCursor, encodeCursor } from '../../core/utils/pagination.js';

export const usersService = {
  /**
   * List users in the directory excluding the caller.
   *
   * @param {Object} params
   * @param {string} params.currentUserId - Authenticated user UUID
   * @param {number} params.limit - Limit (1–100)
   * @param {string} [params.cursor] - Opaque base64url keyset cursor
   * @param {string} [params.search] - Optional name prefix query
   * @returns {Promise<{ users: Array<Object>, page: { limit: number, nextCursor: string|null } }>}
   */
  async list({ currentUserId, limit, cursor, search }) {
    let decodedCursor = null;
    if (cursor) {
      decodedCursor = decodeCursor(cursor);
    }

    const rows = await usersRepository.listUsers({
      currentUserId,
      limit,
      cursor: decodedCursor,
      search,
    });

    const hasNextPage = rows.length > limit;
    const items = hasNextPage ? rows.slice(0, limit) : rows;

    let nextCursor = null;
    if (hasNextPage && items.length > 0) {
      const lastItem = items[items.length - 1];
      nextCursor = encodeCursor({
        createdAt: lastItem.cursor_created_at,
        id: lastItem.id,
      });
    }

    return {
      users: items.map(formatUserDirectoryItem),
      page: {
        limit,
        nextCursor,
      },
    };
  },

  /**
   * Get a user by UUID.
   *
   * @param {string} id - User UUID
   * @returns {Promise<Object|null>}
   */
  async getById(id) {
    return usersRepository.findById(id);
  },
};
