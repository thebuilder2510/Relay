import { pool } from '../../config/db.js';

export const messagesRepository = {
  /**
   * List direct message history between two participants using backward keyset pagination.
   * Fetches rows in reverse chronological order (newest first).
   *
   * @param {Object} params
   * @param {string} params.user1Id - First participant UUID
   * @param {string} params.user2Id - Second participant UUID
   * @param {number} params.limit - Requested page limit (fetches limit + 1)
   * @param {{ createdAt: string, id: string }} [params.before] - Decoded before cursor
   * @returns {Promise<Array<Object>>} Rows in reverse chronological order
   */
  async listDirectMessages({ user1Id, user2Id, limit, before }) {
    const conditions = [
      '((sender_id = $1 AND receiver_id = $2) OR (sender_id = $2 AND receiver_id = $1))',
    ];
    const values = [user1Id, user2Id];
    let paramIndex = 3;

    if (before) {
      conditions.push(
        `(created_at, id) < ($${paramIndex}::timestamptz, $${paramIndex + 1}::uuid)`
      );
      values.push(before.createdAt, before.id);
      paramIndex += 2;
    }

    const fetchLimit = limit + 1;
    values.push(fetchLimit);

    const query = `
      SELECT
        id,
        sender_id,
        receiver_id,
        content,
        created_at,
        delivered_at,
        read_at,
        to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_created_at
      FROM messages
      WHERE ${conditions.join(' AND ')}
      ORDER BY created_at DESC, id DESC
      LIMIT $${paramIndex};
    `;

    const { rows } = await pool.query(query, values);
    return rows;
  },
};
