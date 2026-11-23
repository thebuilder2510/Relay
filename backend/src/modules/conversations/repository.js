import { pool } from '../../config/db.js';

export const conversationsRepository = {
  /**
   * Lists direct conversations for the authenticated user using keyset pagination.
   * Joins other participant's details from `users` and latest message details from `messages`.
   * Orders by `last_message_at DESC, id DESC`.
   *
   * @param {Object} params
   * @param {string} params.userId - Authenticated user UUID
   * @param {number} params.limit - Page limit (fetches limit + 1 to detect hasMore)
   * @param {{ createdAt: string, id: string }} [params.cursor] - Decoded keyset cursor
   * @returns {Promise<Array<Object>>}
   */
  async listConversations({ userId, limit, cursor }) {
    const conditions = ['(c.user1_id = $1 OR c.user2_id = $1)'];
    const values = [userId];
    let paramIndex = 2;

    if (cursor) {
      conditions.push(
        `(c.last_message_at, c.id) < ($${paramIndex}::timestamptz, $${paramIndex + 1}::uuid)`
      );
      values.push(cursor.createdAt, cursor.id);
      paramIndex += 2;
    }

    const fetchLimit = limit + 1;
    values.push(fetchLimit);

    const query = `
      SELECT
        c.id,
        c.user1_id,
        c.user2_id,
        c.last_message_id,
        c.last_message_at,
        c.created_at,
        c.updated_at,
        to_char(c.last_message_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_last_message_at,
        u.id AS other_user_id,
        u.name AS other_user_name,
        m.sender_id AS msg_sender_id,
        m.content AS msg_content,
        to_char(m.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS msg_created_at
      FROM direct_conversations c
      JOIN users u ON u.id = CASE WHEN c.user1_id = $1 THEN c.user2_id ELSE c.user1_id END
      JOIN messages m ON m.id = c.last_message_id
      WHERE ${conditions.join(' AND ')}
      ORDER BY c.last_message_at DESC, c.id DESC
      LIMIT $${paramIndex};
    `;

    const { rows } = await pool.query(query, values);
    return rows;
  },
};
