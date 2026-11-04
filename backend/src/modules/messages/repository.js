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

  /**
   * Persists a direct message using atomic PostgreSQL ON CONFLICT (id) DO NOTHING.
   * If a conflict occurs on id, retrieves the existing row and compares sender_id, receiver_id, and content.
   *
   * @param {Object} params
   * @param {string} params.id - Client-generated message UUID
   * @param {string} params.senderId - Sender UUID
   * @param {string} params.receiverId - Recipient UUID
   * @param {string} params.content - Raw message content (untrimmed)
   * @returns {Promise<{ status: 'inserted' | 'idempotent_duplicate' | 'conflict', message: Object }>}
   */
  async createDirectMessageWithIdempotency({ id, senderId, receiverId, content }) {
    const insertQuery = `
      INSERT INTO messages (id, sender_id, receiver_id, content)
      VALUES ($1, $2, $3, $4)
      ON CONFLICT (id) DO NOTHING
      RETURNING
        id,
        sender_id,
        receiver_id,
        content,
        created_at,
        delivered_at,
        read_at;
    `;
    const insertResult = await pool.query(insertQuery, [id, senderId, receiverId, content]);

    if (insertResult.rows.length > 0) {
      return {
        status: 'inserted',
        message: insertResult.rows[0],
      };
    }

    const selectQuery = `
      SELECT
        id,
        sender_id,
        receiver_id,
        content,
        created_at,
        delivered_at,
        read_at
      FROM messages
      WHERE id = $1;
    `;
    const selectResult = await pool.query(selectQuery, [id]);
    const existing = selectResult.rows[0];

    if (!existing) {
      throw new Error('Concurrent message insertion failed to resolve');
    }

    const isMatch =
      existing.sender_id === senderId &&
      existing.receiver_id === receiverId &&
      existing.content === content;

    if (isMatch) {
      return {
        status: 'idempotent_duplicate',
        message: existing,
      };
    }

    return {
      status: 'conflict',
      message: existing,
    };
  },
};
