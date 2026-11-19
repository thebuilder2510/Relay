import apiClient from './client';

/**
 * User Directory & Search API Service
 * Encapsulates REST calls to /api/v1/users
 */
export const usersApi = {
  /**
   * Search / list users in the directory.
   *
   * @param {Object} params
   * @param {string} [params.search] - Optional case-insensitive name prefix (max 100 chars)
   * @param {number} [params.limit=50] - Number of items to return (1-100)
   * @param {string} [params.cursor] - Keyset cursor from previous page
   * @param {AbortSignal} [params.signal] - AbortSignal for request cancellation
   * @returns {Promise<{ users: Array<{ id: string, name: string }>, page: { limit: number, nextCursor: string|null } }>}
   */
  async listUsers({ search, limit = 50, cursor, signal } = {}) {
    const params = {};

    if (search && typeof search === 'string' && search.trim().length > 0) {
      params.search = search.trim();
    }
    if (limit && Number.isInteger(limit) && limit >= 1 && limit <= 100) {
      params.limit = limit;
    }
    if (cursor && typeof cursor === 'string' && cursor.trim().length > 0) {
      params.cursor = cursor.trim();
    }

    return apiClient.get('/users', {
      params,
      signal,
    });
  },
};

export default usersApi;
