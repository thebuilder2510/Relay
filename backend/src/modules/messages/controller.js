import { messagesService } from './service.js';

export const messagesController = {
  /**
   * Handle GET /api/v1/messages
   * Returns direct message history between the authenticated user and target userId.
   */
  async listDirectHistory(req, res) {
    const { userId, limit, before } = req.query;
    const currentUserId = req.user.id;

    const result = await messagesService.getDirectHistory({
      currentUserId,
      targetUserId: userId,
      limit,
      beforeCursor: before,
    });

    return res.status(200).json(result);
  },
};
