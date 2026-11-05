import { messagesRepository } from './repository.js';
import { formatMessageDto } from './dtos.js';
import { usersService } from '../users/service.js';
import { decodeCursor, encodeCursor } from '../../core/utils/pagination.js';
import { AppError } from '../../core/errors/appError.js';
import { ERROR_CODES } from '../../core/errors/errorCodes.js';
import { pool } from '../../config/db.js';
import { READ_IDS_MAX } from './constants.js';

export const messagesService = {
  /**
   * Retrieve direct message conversation history between the caller and a target user.
   *
   * @param {Object} params
   * @param {string} params.currentUserId - Authenticated user UUID
   * @param {string} params.targetUserId - Target conversation participant UUID
   * @param {number} params.limit - Limit (1–100, default 50)
   * @param {string} [params.beforeCursor] - Keyset cursor representing the upper time bound
   * @returns {Promise<{ messages: Array<Object>, page: { limit: number, hasMore: boolean, nextBefore: string|null } }>}
   */
  async getDirectHistory({ currentUserId, targetUserId, limit, beforeCursor }) {
    if (targetUserId === currentUserId) {
      throw new AppError(
        400,
        ERROR_CODES.VALIDATION_ERROR,
        'Cannot retrieve conversation history with yourself'
      );
    }

    // Verify target participant exists via public service interface of users module
    const targetUser = await usersService.getById(targetUserId);
    if (!targetUser) {
      throw new AppError(
        404,
        ERROR_CODES.NOT_FOUND,
        'User not found'
      );
    }

    let decodedBefore = null;
    if (beforeCursor) {
      decodedBefore = decodeCursor(beforeCursor);
    }

    const rows = await messagesRepository.listDirectMessages({
      user1Id: currentUserId,
      user2Id: targetUserId,
      limit,
      before: decodedBefore,
    });

    const hasMore = rows.length > limit;
    const pageRows = hasMore ? rows.slice(0, limit) : rows;

    let nextBefore = null;
    if (hasMore && pageRows.length > 0) {
      const oldestItem = pageRows[pageRows.length - 1];
      nextBefore = encodeCursor({
        createdAt: oldestItem.cursor_created_at,
        id: oldestItem.id,
      });
    }

    // Return the selected page in ascending chronological order (oldest to newest)
    pageRows.reverse();

    return {
      messages: pageRows.map(formatMessageDto),
      page: {
        limit,
        hasMore,
        nextBefore,
      },
    };
  },

  /**
   * Sends a direct message from the authenticated sender to a recipient.
   * Enforces sender !== to, verifies recipient existence, and handles atomic idempotency.
   *
   * @param {Object} params
   * @param {string} params.senderId - Authenticated sender UUID
   * @param {string} params.id - Client-generated message UUID
   * @param {string} params.to - Recipient user UUID
   * @param {string} params.content - Raw message content
   * @returns {Promise<{ isDuplicate: boolean, message: Object }>}
   */
  async sendDirectMessage({ senderId, id, to, content }) {
    if (to === senderId) {
      throw new AppError(
        400,
        ERROR_CODES.VALIDATION_ERROR,
        'Cannot send a direct message to yourself'
      );
    }

    const recipient = await usersService.getById(to);
    if (!recipient) {
      throw new AppError(
        404,
        ERROR_CODES.NOT_FOUND,
        'Recipient user not found'
      );
    }

    const result = await messagesRepository.createDirectMessageWithIdempotency({
      id,
      senderId,
      receiverId: to,
      content,
    });

    if (result.status === 'conflict') {
      throw new AppError(
        409,
        ERROR_CODES.IDEMPOTENCY_CONFLICT,
        'Message ID was already used with different parameters'
      );
    }

    return {
      isDuplicate: result.status === 'idempotent_duplicate',
      message: formatMessageDto(result.message),
    };
  },

  /**
   * Marks a set of direct messages as read and delivered within an atomic PostgreSQL transaction.
   * Uses row-locking CTE in repository to capture pre-update delivery state without race conditions.
   *
   * @param {Object} params
   * @param {string} params.currentUserId - Authenticated recipient user UUID
   * @param {string} params.senderId - Original sender user UUID (from 'to' parameter)
   * @param {Array<string>} params.messageIds - Message UUIDs to mark read
   * @param {Function} [params._onStep] - Optional hook for observing transaction steps (BEGIN, UPDATE, COMMIT)
   * @param {Function} [params._onBeforeCommit] - Optional hook for testing transaction rollback between UPDATE and COMMIT
   * @returns {Promise<{ updatedIds: Array<string>, newlyDeliveredIds: Array<string> }>}
   */
  async markMessagesRead({
    currentUserId,
    senderId,
    messageIds,
    _onStep = null,
    _onBeforeCommit = null,
  }) {
    if (senderId === currentUserId) {
      throw new AppError(
        400,
        ERROR_CODES.VALIDATION_ERROR,
        'Cannot mark messages sent by yourself as read'
      );
    }

    const uniqueIds = Array.from(new Set(messageIds));
    if (uniqueIds.length === 0 || uniqueIds.length > READ_IDS_MAX) {
      throw new AppError(
        400,
        ERROR_CODES.VALIDATION_ERROR,
        `Cannot specify more than ${READ_IDS_MAX} unique message IDs`
      );
    }

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      if (typeof _onStep === 'function') _onStep('BEGIN');

      const rows = await messagesRepository.markMessagesAsRead(client, {
        messageIds: uniqueIds,
        senderId,
        receiverId: currentUserId,
      });
      if (typeof _onStep === 'function') _onStep('UPDATE');

      // Hook for deterministic rollback testing: force failure after UPDATE but before COMMIT
      if (typeof _onBeforeCommit === 'function') {
        await _onBeforeCommit(client);
      }

      await client.query('COMMIT');
      if (typeof _onStep === 'function') _onStep('COMMIT');

      const updatedIds = rows.map((r) => r.id);
      const newlyDeliveredIds = rows
        .filter((r) => r.was_undelivered)
        .map((r) => r.id);

      return {
        updatedIds,
        newlyDeliveredIds,
      };
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  },
};
