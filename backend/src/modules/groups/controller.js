import { groupsService } from './service.js';
import { toGroupHistoryPageDto } from './dtos.js';

export const groupsController = {
  /**
   * POST /api/v1/groups
   * Create a new group and add initial members.
   */
  async createGroup(req, res) {
    const result = await groupsService.createGroup({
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
    const result = await groupsService.listGroups(req.user.id);
    return res.status(200).json(result);
  },

  /**
   * GET /api/v1/groups/:groupId
   * Get details and member list for a group.
   */
  async getGroupDetails(req, res) {
    const result = await groupsService.getGroupDetails({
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
    await groupsService.addMember({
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
    await groupsService.removeMember({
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
    const result = await groupsService.updateMemberRole({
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
    await groupsService.deleteGroup({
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
    const result = await groupsService.getGroupHistory({
      groupId: req.params.groupId,
      callerId: req.user.id,
      limit: req.query.limit,
      beforeCursor: req.query.before,
    });
    return res.status(200).json(toGroupHistoryPageDto(result));
  },
};
