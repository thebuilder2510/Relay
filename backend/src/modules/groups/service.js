import { pool } from '../../config/db.js';
import { env } from '../../config/env.js';
import { groupsRepository } from './repository.js';
import { AppError } from '../../core/errors/appError.js';
import { ERROR_CODES } from '../../core/errors/errorCodes.js';
import { decodeCursor, encodeCursor } from '../../core/utils/pagination.js';
import { logger } from '../../core/utils/logger.js';
import {
  toGroupCreatedDto,
  toGroupListDto,
  toGroupDetailsDto,
  toMemberUpdatedDto,
} from './dtos.js';

export function createGroupsService({ pool, groupsRepository, membershipCache, pubsub }) {
  if (!pool) {
    throw new Error('createGroupsService requires an explicit pool instance');
  }
  if (!groupsRepository) {
    throw new Error('createGroupsService requires an explicit groupsRepository instance');
  }
  if (!membershipCache) {
    throw new Error('createGroupsService requires an explicit membershipCache instance');
  }
  if (!pubsub) {
    throw new Error('createGroupsService requires an explicit pubsub instance');
  }

  return {
  /**
   * Create a new group and add initial members atomically.
   *
   * @param {Object} params
   * @param {string} params.name - Group name
   * @param {Array<string>} [params.memberIds=[]] - Initial member UUIDs
   * @param {string} params.createdBy - Creator user UUID
   * @returns {Promise<Object>} Created group DTO
   */
  async createGroup({ name, memberIds = [], createdBy }) {
    // Deduplicate member IDs and exclude creator
    const uniqueMemberIds = Array.from(new Set(memberIds)).filter(
      (id) => id !== createdBy
    );

    // Enforce total group capacity (1 creator + initial members)
    const totalCount = 1 + uniqueMemberIds.length;
    if (totalCount > env.GROUP_MAX_MEMBERS) {
      throw new AppError(
        400,
        ERROR_CODES.VALIDATION_ERROR,
        `Group cannot exceed ${env.GROUP_MAX_MEMBERS} members`
      );
    }

    const client = await pool.connect();
    try {
      await client.query('BEGIN');

      // Verify all referenced initial members exist
      if (uniqueMemberIds.length > 0) {
        const existingUserIds = await groupsRepository.verifyUsersExist(
          client,
          uniqueMemberIds
        );
        if (existingUserIds.length !== uniqueMemberIds.length) {
          throw new AppError(
            404,
            ERROR_CODES.NOT_FOUND,
            'One or more referenced users not found'
          );
        }
      }

      // Insert group row
      const group = await groupsRepository.createGroup(client, {
        name,
        createdBy,
      });

      // Insert creator as ADMIN
      await groupsRepository.insertGroupMember(client, {
        groupId: group.id,
        userId: createdBy,
        role: 'ADMIN',
      });

      // Insert initial members as MEMBER
      if (uniqueMemberIds.length > 0) {
        await groupsRepository.insertGroupMembersBatch(client, {
          groupId: group.id,
          userIds: uniqueMemberIds,
          role: 'MEMBER',
        });
      }

      await client.query('COMMIT');
      return toGroupCreatedDto(group);
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  },

  /**
   * List all groups where the caller is a member.
   *
   * @param {string} userId - Caller user UUID
   * @returns {Promise<Object>} List of groups DTO
   */
  async listGroups(userId) {
    const rows = await groupsRepository.listGroupsByUserId(userId);
    return toGroupListDto(rows);
  },

  /**
   * Get group details and member list for members of the group.
   * Conceals non-membership as 404 NOT_FOUND.
   *
   * @param {Object} params
   * @param {string} params.groupId - Group UUID
   * @param {string} params.callerId - Caller user UUID
   * @returns {Promise<Object>} GroupDetails DTO
   */
  async getGroupDetails({ groupId, callerId }) {
    // Check caller membership
    const membership = await groupsRepository.getMembership(
      pool,
      groupId,
      callerId
    );
    if (!membership) {
      throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Group not found');
    }

    const group = await groupsRepository.getGroupById(groupId);
    if (!group) {
      throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Group not found');
    }

    const members = await groupsRepository.getGroupMembers(groupId);
    return toGroupDetailsDto(group, members);
  },

  /**
   * Add a member to an existing group.
   * Enforces pessimistic group row lock, admin privileges, user existence, duplicate check, and group capacity.
   *
   * @param {Object} params
   * @param {string} params.groupId - Group UUID
   * @param {string} params.callerId - Caller user UUID
   * @param {string} params.targetUserId - Target user UUID to add
   * @returns {Promise<void>}
   */
  async addMember({ groupId, callerId, targetUserId }) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');

      // 1. Lock group row
      const group = await groupsRepository.lockGroup(client, groupId);
      if (!group) {
        throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Group not found');
      }

      // 2. Check caller membership (concealed 404)
      const callerMembership = await groupsRepository.getMembership(
        client,
        groupId,
        callerId
      );
      if (!callerMembership) {
        throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Group not found');
      }

      // 3. Check admin privilege
      if (callerMembership.role !== 'ADMIN') {
        throw new AppError(
          403,
          ERROR_CODES.FORBIDDEN,
          'Admin privileges required'
        );
      }

      // 4. Verify target user exists
      const userExists = await groupsRepository.checkUserExists(
        client,
        targetUserId
      );
      if (!userExists) {
        throw new AppError(404, ERROR_CODES.NOT_FOUND, 'User not found');
      }

      // 5. Check if target user is already a member
      const existingMembership = await groupsRepository.getMembership(
        client,
        groupId,
        targetUserId
      );
      if (existingMembership) {
        throw new AppError(
          409,
          ERROR_CODES.CONFLICT,
          'User is already a member of this group'
        );
      }

      // 6. Check group capacity
      const currentCount = await groupsRepository.countMembers(client, groupId);
      if (currentCount >= env.GROUP_MAX_MEMBERS) {
        throw new AppError(
          400,
          ERROR_CODES.VALIDATION_ERROR,
          'Group has reached maximum member limit'
        );
      }

      // 7. Insert new member as MEMBER
      await groupsRepository.insertGroupMember(client, {
        groupId,
        userId: targetUserId,
        role: 'MEMBER',
      });

      await client.query('COMMIT');
      membershipCache.delete(groupId);
      try {
        await pubsub.publishMembershipInvalidated({ groupId });
      } catch (pubErr) {
        logger.error({ err: pubErr.message, groupId }, 'Failed to publish membership.invalidated post-commit');
      }
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  },

  /**
   * Remove a member or self-leave from a group.
   * Enforces pessimistic group row lock, authorization (admin or self), and last-admin invariant.
   *
   * @param {Object} params
   * @param {string} params.groupId - Group UUID
   * @param {string} params.callerId - Caller user UUID
   * @param {string} params.targetUserId - Target user UUID to remove
   * @returns {Promise<void>}
   */
  async removeMember({ groupId, callerId, targetUserId }) {
    const isSelfLeave = callerId === targetUserId;

    const client = await pool.connect();
    try {
      await client.query('BEGIN');

      // 1. Lock group row
      const group = await groupsRepository.lockGroup(client, groupId);
      if (!group) {
        throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Group not found');
      }

      // 2. Check caller membership (concealed 404)
      const callerMembership = await groupsRepository.getMembership(
        client,
        groupId,
        callerId
      );
      if (!callerMembership) {
        throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Group not found');
      }

      // 3. Check authorization (admin or self)
      if (!isSelfLeave && callerMembership.role !== 'ADMIN') {
        throw new AppError(
          403,
          ERROR_CODES.FORBIDDEN,
          'Admin privileges required'
        );
      }

      // 4. Check target member exists
      const targetMembership = await groupsRepository.getMembership(
        client,
        groupId,
        targetUserId
      );
      if (!targetMembership) {
        throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Member not found');
      }

      // 5. Enforce last-admin invariant if target is ADMIN
      if (targetMembership.role === 'ADMIN') {
        const adminCount = await groupsRepository.countAdmins(client, groupId);
        if (adminCount <= 1) {
          throw new AppError(
            409,
            ERROR_CODES.CONFLICT,
            'Cannot remove the last admin. Promote another member first.'
          );
        }
      }

      // 6. Delete member row
      await groupsRepository.removeMember(client, groupId, targetUserId);

      await client.query('COMMIT');
      membershipCache.delete(groupId);
      try {
        await pubsub.publishMembershipInvalidated({ groupId });
      } catch (pubErr) {
        logger.error({ err: pubErr.message, groupId }, 'Failed to publish membership.invalidated post-commit');
      }
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  },

  /**
   * Change a member's role in a group.
   * Enforces pessimistic group row lock, admin privileges, and last-admin invariant on demotion.
   *
   * @param {Object} params
   * @param {string} params.groupId - Group UUID
   * @param {string} params.callerId - Caller user UUID
   * @param {string} params.targetUserId - Target member UUID
   * @param {'ADMIN'|'MEMBER'} params.newRole - New role
   * @returns {Promise<Object>} Member updated DTO
   */
  async updateMemberRole({ groupId, callerId, targetUserId, newRole }) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');

      // 1. Lock group row
      const group = await groupsRepository.lockGroup(client, groupId);
      if (!group) {
        throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Group not found');
      }

      // 2. Check caller membership (concealed 404)
      const callerMembership = await groupsRepository.getMembership(
        client,
        groupId,
        callerId
      );
      if (!callerMembership) {
        throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Group not found');
      }

      // 3. Check admin privilege
      if (callerMembership.role !== 'ADMIN') {
        throw new AppError(
          403,
          ERROR_CODES.FORBIDDEN,
          'Admin privileges required'
        );
      }

      // 4. Check target member exists
      const targetMembership = await groupsRepository.getMembership(
        client,
        groupId,
        targetUserId
      );
      if (!targetMembership) {
        throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Member not found');
      }

      // 5. Enforce last-admin invariant on demotion
      if (targetMembership.role === 'ADMIN' && newRole === 'MEMBER') {
        const adminCount = await groupsRepository.countAdmins(client, groupId);
        if (adminCount <= 1) {
          throw new AppError(
            409,
            ERROR_CODES.CONFLICT,
            'Cannot demote the last admin. Promote another member first.'
          );
        }
      }

      // 6. Update role
      const updated = await groupsRepository.updateMemberRole(
        client,
        groupId,
        targetUserId,
        newRole
      );

      await client.query('COMMIT');
      membershipCache.delete(groupId);
      try {
        await pubsub.publishMembershipInvalidated({ groupId });
      } catch (pubErr) {
        logger.error({ err: pubErr.message, groupId }, 'Failed to publish membership.invalidated post-commit');
      }
      return toMemberUpdatedDto({
        userId: updated.user_id,
        role: updated.role,
      });
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  },

  /**
   * Explicitly delete a group.
   * Enforces pessimistic group row lock, admin privileges, and cascades deletion.
   *
   * @param {Object} params
   * @param {string} params.groupId - Group UUID
   * @param {string} params.callerId - Caller user UUID
   * @returns {Promise<void>}
   */
  async deleteGroup({ groupId, callerId }) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');

      // 1. Lock group row
      const group = await groupsRepository.lockGroup(client, groupId);
      if (!group) {
        throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Group not found');
      }

      // 2. Check caller membership (concealed 404)
      const callerMembership = await groupsRepository.getMembership(
        client,
        groupId,
        callerId
      );
      if (!callerMembership) {
        throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Group not found');
      }

      // 3. Check admin privilege
      if (callerMembership.role !== 'ADMIN') {
        throw new AppError(
          403,
          ERROR_CODES.FORBIDDEN,
          'Admin privileges required'
        );
      }

      // 4. Delete group (cascades to group_members and group_messages)
      await groupsRepository.deleteGroup(client, groupId);

      await client.query('COMMIT');
      membershipCache.delete(groupId);
      try {
        await pubsub.publishMembershipInvalidated({ groupId });
      } catch (pubErr) {
        logger.error({ err: pubErr.message, groupId }, 'Failed to publish membership.invalidated post-commit');
      }
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  },

  /**
   * Send a group message within an atomic, serialized transaction.
   *
   * 1. Acquires row lock on the parent group (SELECT ... FOR UPDATE).
   * 2. Checks active caller membership (throws 403 FORBIDDEN if not member).
   * 3. Retrieves authoritative sender display name (throws 404 NOT_FOUND if missing).
   * 4. Idempotently inserts message row (ON CONFLICT (id) DO NOTHING).
   * 5. If duplicate, verifies senderId, groupId, and exact content match (throws 409 IDEMPOTENCY_CONFLICT if not).
   * 6. Captures recipient user IDs at commit time.
   * 7. Commits transaction.
   *
   * @param {Object} params
   * @param {string} params.senderId - Sender UUID
   * @param {string} params.id - Client-generated message UUID
   * @param {string} params.groupId - Group UUID
   * @param {string} params.content - Raw message content
   * @returns {Promise<{ message: Object, isDuplicate: boolean, recipientUserIds: Array<string>, groupName: string, senderName: string }>}
   */
  async sendGroupMessage({ senderId, id, groupId, content }) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');

      // 1. Lock parent group row to serialize with concurrent membership mutations
      const group = await groupsRepository.lockGroup(client, groupId);
      if (!group) {
        throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Group not found');
      }

      // 2. Verify sender active membership
      const membership = await groupsRepository.getMembership(client, groupId, senderId);
      if (!membership) {
        throw new AppError(
          403,
          ERROR_CODES.FORBIDDEN,
          'You are not a member of this group'
        );
      }

      // 3. Retrieve authoritative sender display name from database
      const senderName = await groupsRepository.getUserName(client, senderId);
      if (!senderName) {
        throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Sender user not found');
      }

      // 4. Idempotent insert with ON CONFLICT (id) DO NOTHING
      let message = await groupsRepository.insertGroupMessage(client, {
        id,
        groupId,
        senderId,
        content,
      });

      let isDuplicate = false;
      if (!message) {
        // Row already existed; fetch existing message
        const existing = await groupsRepository.getGroupMessageById(client, id);
        if (!existing) {
          throw new AppError(500, ERROR_CODES.INTERNAL_ERROR, 'Failed to resolve existing group message');
        }

        // Compare senderId, groupId, and exact raw content
        if (
          existing.senderId !== senderId ||
          existing.groupId !== groupId ||
          existing.content !== content
        ) {
          throw new AppError(
            409,
            ERROR_CODES.IDEMPOTENCY_CONFLICT,
            'Message ID reuse with conflicting attributes'
          );
        }

        message = existing;
        isDuplicate = true;
      }

      // 5. Snapshot recipient user IDs at commit time (excluding sender)
      let recipientUserIds = [];
      if (!isDuplicate) {
        recipientUserIds = await groupsRepository.getGroupRecipients(client, groupId, senderId);
      }

      await client.query('COMMIT');

      return {
        message,
        isDuplicate,
        recipientUserIds,
        groupName: group.name,
        senderName,
      };
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  },

  /**
   * Retrieve group message history with backward keyset pagination.
   *
   * @param {Object} params
   * @param {string} params.groupId - Group UUID
   * @param {string} params.callerId - Caller user UUID
   * @param {number} [params.limit=50] - Number of items to return
   * @param {string} [params.beforeCursor] - Keyset cursor
   * @returns {Promise<{ messages: Array<Object>, limit: number, hasMore: boolean, nextBefore: string|null }>}
   */
  async getGroupHistory({ groupId, callerId, limit = 50, beforeCursor }) {
    // Concealed 404 NOT_FOUND if group absent or caller not a member
    const membership = await groupsRepository.getMembership(pool, groupId, callerId);
    if (!membership) {
      throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Group not found');
    }

    let before = null;
    if (beforeCursor) {
      before = decodeCursor(beforeCursor);
    }

    const rows = await groupsRepository.listGroupMessages({
      groupId,
      limit,
      before,
    });

    const hasMore = rows.length > limit;
    const pageRows = hasMore ? rows.slice(0, limit) : rows;

    let nextBefore = null;
    if (hasMore && pageRows.length > 0) {
      const oldestRow = pageRows[pageRows.length - 1];
      nextBefore = encodeCursor({
        createdAt: oldestRow.createdAt,
        id: oldestRow.id,
      });
    }

    // Chronological order within page (ascending)
    const chronologicalMessages = [...pageRows].reverse();

    return {
      messages: chronologicalMessages,
      limit,
      hasMore,
      nextBefore,
    };
  },
  };
}
