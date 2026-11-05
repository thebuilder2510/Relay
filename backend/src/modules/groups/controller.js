import { toGroupHistoryPageDto } from './dtos.js';
import { AppError } from '../../core/errors/appError.js';
import { ERROR_CODES } from '../../core/errors/errorCodes.js';

/**
 * Retrieves the injected groupsService instance from Express app settings.
 *
 * @param {import('express').Request} req
 * @returns {Object} groupsService instance
 */
function getGroupsService(req) {
  const service = req.app.get('groupsService');
  if (!service) {
    throw new AppError(500, ERROR_CODES.INTERNAL_ERROR, 'groupsService is not initialized on Express app');
  }
  return service;
}

export const groupsController = {
  /**
   * POST /api/v1/groups
   * Create a new group and add initial members.
   */
  async createGroup(req, res) {
    const result = await getGroupsService(req).createGroup({
      name: req.body.name,
      memberIds: req.body.memberIds,
      createdBy: req.user.id,
    });
    return res.status(201).json(result);
  },

  /**
   * GET /api/v1/groups
   * List groups where the caller is a member.
   */
  async listGroups(req, res) {
    const result = await getGroupsService(req).listGroups(req.user.id);
    return res.status(200).json(result);
  },

  /**
   * GET /api/v1/groups/:groupId
   * Get details and member list for a group.
   */
  async getGroupDetails(req, res) {
    const result = await getGroupsService(req).getGroupDetails({
      groupId: req.params.groupId,
      callerId: req.user.id,
    });
    return res.status(200).json(result);
  },

  /**
   * POST /api/v1/groups/:groupId/members
   * Add a new member to an existing group.
   */
  async addMember(req, res) {
    await getGroupsService(req).addMember({
      groupId: req.params.groupId,
      callerId: req.user.id,
      targetUserId: req.body.userId,
    });
    return res.status(201).json({ success: true });
  },

  /**
   * DELETE /api/v1/groups/:groupId/members/:userId
   * Remove a member from a group, or self-leave.
   */
  async removeMember(req, res) {
    await getGroupsService(req).removeMember({
      groupId: req.params.groupId,
      callerId: req.user.id,
      targetUserId: req.params.userId,
    });
    return res.status(204).end();
  },

  /**
   * PATCH /api/v1/groups/:groupId/members/:userId
   * Change a member's role in a group.
   */
  async updateMemberRole(req, res) {
    const result = await getGroupsService(req).updateMemberRole({
      groupId: req.params.groupId,
      callerId: req.user.id,
      targetUserId: req.params.userId,
      newRole: req.body.role,
    });
    return res.status(200).json(result);
  },

  /**
   * DELETE /api/v1/groups/:groupId
   * Explicitly delete a group and cascade delete its members and messages.
   */
  async deleteGroup(req, res) {
    await getGroupsService(req).deleteGroup({
      groupId: req.params.groupId,
      callerId: req.user.id,
    });
    return res.status(204).end();
  },

  /**
   * GET /api/v1/groups/:groupId/messages
   * List group messages with keyset pagination.
   */
  async listGroupMessages(req, res) {
    const result = await getGroupsService(req).getGroupHistory({
      groupId: req.params.groupId,
      callerId: req.user.id,
      limit: req.query.limit,
      beforeCursor: req.query.before,
    });
    return res.status(200).json(toGroupHistoryPageDto(result));
  },
};
