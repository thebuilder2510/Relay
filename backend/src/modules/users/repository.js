import { pool } from '../../config/db.js';

export const usersRepository = {
  /**
   * List users with keyset pagination, caller exclusion, and optional name-prefix search.
   *
   * @param {Object} params
   * @param {string} params.currentUserId - Caller UUID to exclude
   * @param {number} params.limit - Number of items to fetch (will query limit + 1)
   * @param {{ createdAt: string, id: string }} [params.cursor] - Decoded keyset cursor
   * @param {string} [params.search] - Optional case-insensitive name prefix
   * @returns {Promise<Array<Object>>} Rows matching criteria
   */
  async listUsers({ currentUserId, limit, cursor, search }) {
    const conditions = ['id != $1'];
    const values = [currentUserId];
    let paramIndex = 2;

    if (search && search.trim() !== '') {
      const escaped = search.trim().replace(/[%_\\]/g, '\\$&');
      conditions.push(`name ILIKE $${paramIndex}`);
      values.push(`${escaped}%`);
      paramIndex++;
    }

    if (cursor) {
      conditions.push(
        `(created_at, id) > ($${paramIndex}::timestamptz, $${paramIndex + 1}::uuid)`
      );
      values.push(cursor.createdAt, cursor.id);
      paramIndex += 2;
    }

    const fetchLimit = limit + 1;
    values.push(fetchLimit);

    const query = `
      SELECT
        id,
        name,
        to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_created_at
      FROM users
      WHERE ${conditions.join(' AND ')}
      ORDER BY created_at ASC, id ASC
      LIMIT $${paramIndex};
    `;

    const { rows } = await pool.query(query, values);
    return rows;
  },
};
