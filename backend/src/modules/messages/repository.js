import crypto from 'node:crypto';
import { pool } from '../../config/db.js';

/**
 * Generates a deterministic 64-bit signed integer lock key for a recipient UUID.
 * Used for transaction-scoped PostgreSQL advisory locks during delivery reconciliation.
 *
 * @param {string} recipientId - Recipient user UUID
 * @returns {string} Stringified 64-bit signed integer for PostgreSQL bigint binding
 */
export function getRecipientLockKey(recipientId) {
  const hash = crypto.createHash('sha256')
    .update(`relay:reconcile:${recipientId}`)
    .digest();

  return hash.readBigInt64BE(0).toString();
}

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
   * Persists a direct message and updates its conversation metadata atomically within a single PostgreSQL transaction.
   * If a conflict occurs on id, retrieves the existing row and compares sender_id, receiver_id, and content.
   * Duplicate messages do not update conversation metadata.
   * Monotonic check ensures out-of-order or concurrent older messages cannot overwrite newer conversation metadata.
   *
   * @param {Object} params
   * @param {string} params.id - Client-generated message UUID
   * @param {string} params.senderId - Sender UUID
   * @param {string} params.receiverId - Recipient UUID
   * @param {string} params.content - Raw message content (untrimmed)
   * @returns {Promise<{ status: 'inserted' | 'idempotent_duplicate' | 'conflict', message: Object }>}
   */
  async createDirectMessageWithIdempotency({ id, senderId, receiverId, content }) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');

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
      const insertResult = await client.query(insertQuery, [id, senderId, receiverId, content]);

      if (insertResult.rows.length > 0) {
        const message = insertResult.rows[0];
        const user1Id = senderId < receiverId ? senderId : receiverId;
        const user2Id = senderId < receiverId ? receiverId : senderId;

        const upsertConversationQuery = `
          INSERT INTO direct_conversations (
            user1_id,
            user2_id,
            last_message_id,
            last_message_at,
            created_at,
            updated_at
          )
          VALUES ($1, $2, $3, $4, now(), now())
          ON CONFLICT (user1_id, user2_id) DO UPDATE
          SET
            last_message_id = EXCLUDED.last_message_id,
            last_message_at = EXCLUDED.last_message_at,
            updated_at = now()
          WHERE
            direct_conversations.last_message_at < EXCLUDED.last_message_at
            OR (
              direct_conversations.last_message_at = EXCLUDED.last_message_at
              AND direct_conversations.last_message_id < EXCLUDED.last_message_id
            );
        `;
        await client.query(upsertConversationQuery, [
          user1Id,
          user2Id,
          message.id,
          message.created_at,
        ]);

        await client.query('COMMIT');
        return {
          status: 'inserted',
          message,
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
      const selectResult = await client.query(selectQuery, [id]);
      const existing = selectResult.rows[0];

      if (!existing) {
        throw new Error('Concurrent message insertion failed to resolve');
      }

      const isMatch =
        existing.sender_id === senderId &&
        existing.receiver_id === receiverId &&
        existing.content === content;

      if (isMatch) {
        // Idempotent duplicate: commit cleanly without updating conversation metadata
        await client.query('COMMIT');
        return {
          status: 'idempotent_duplicate',
          message: existing,
        };
      }

      await client.query('ROLLBACK');
      return {
        status: 'conflict',
        message: existing,
      };
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  },

  /**
   * Atomically transitions matching messages to read and delivered (if previously undelivered),
   * using a row-locking CTE to capture the pre-update delivery state without race conditions.
   *
   * @param {import('pg').PoolClient|import('pg').Pool} [executor=pool] - Query executor
   * @param {Object} params
   * @param {Array<string>} params.messageIds - Deduplicated requested message UUIDs (max 100)
   * @param {string} params.senderId - Original sender UUID (from 'to' parameter)
   * @param {string} params.receiverId - Authenticated recipient UUID
   * @returns {Promise<Array<{ id: string, sender_id: string, was_undelivered: boolean }>>}
   */
  async markMessagesAsRead(executor, { messageIds, senderId, receiverId }) {
    const client = executor || pool;
    const query = `
      WITH eligible AS (
        SELECT id, (delivered_at IS NULL) AS was_undelivered
        FROM messages
        WHERE id = ANY($1::uuid[])
          AND sender_id = $2
          AND receiver_id = $3
          AND read_at IS NULL
        FOR UPDATE
      ),
      updated AS (
        UPDATE messages AS m
        SET read_at = now(),
            delivered_at = COALESCE(m.delivered_at, now())
        FROM eligible AS e
        WHERE m.id = e.id
        RETURNING m.id, m.sender_id, e.was_undelivered
      )
      SELECT id, sender_id, was_undelivered FROM updated;
    `;
    const { rows } = await client.query(query, [messageIds, senderId, receiverId]);
    return rows;
  },

  /**
   * Conditionally marks a direct message as delivered at send time if delivered_at IS NULL.
   * Atomic single-statement update returning id and sender_id if newly transitioned.
   *
   * @param {Object|import('pg').PoolClient} executorOrParams
   * @param {Object} [maybeParams]
   * @returns {Promise<{ id: string, sender_id: string } | null>}
   */
  async markDirectMessageDeliveredAtSend(executorOrParams, maybeParams) {
    const isClient = executorOrParams && typeof executorOrParams.query === 'function';
    const client = isClient ? executorOrParams : (executorOrParams?.client || pool);
    const params = isClient ? maybeParams : executorOrParams;
    const { messageId } = params;

    const query = `
      UPDATE messages
      SET delivered_at = now()
      WHERE id = $1
        AND delivered_at IS NULL
      RETURNING id, sender_id;
    `;
    const { rows } = await client.query(query, [messageId]);
    return rows[0] || null;
  },

  /**
   * Atomically acquires a PostgreSQL transaction-scoped advisory lock for the recipient
   * and transitions up to limit undelivered direct messages to delivered using FOR UPDATE.
   *
   * @param {import('pg').PoolClient|Object} clientOrParams
   * @param {Object} [maybeParams]
   * @returns {Promise<Array<{ id: string, sender_id: string }>>}
   */
  async markPendingDirectMessagesDeliveredForReceiver(clientOrParams, maybeParams) {
    const isClient = clientOrParams && typeof clientOrParams.query === 'function';
    const client = isClient ? clientOrParams : clientOrParams?.client;
    const params = isClient ? maybeParams : clientOrParams;

    if (!client || typeof client.query !== 'function') {
      throw new Error('markPendingDirectMessagesDeliveredForReceiver requires an active transaction client');
    }

    const { receiverId, limit = 500 } = params;
    const lockKey = getRecipientLockKey(receiverId);
    await client.query('SELECT pg_advisory_xact_lock($1::bigint)', [lockKey]);

    const query = `
      WITH eligible AS (
        SELECT id, sender_id
        FROM messages
        WHERE receiver_id = $1
          AND delivered_at IS NULL
        ORDER BY created_at ASC
        LIMIT $2
        FOR UPDATE
      ),
      updated AS (
        UPDATE messages AS m
        SET delivered_at = now()
        FROM eligible AS e
        WHERE m.id = e.id
        RETURNING m.id, m.sender_id
      )
      SELECT id, sender_id FROM updated;
    `;
    const { rows } = await client.query(query, [receiverId, limit]);
    return rows;
  },
};
