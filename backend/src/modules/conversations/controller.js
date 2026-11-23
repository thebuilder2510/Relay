import { conversationsService } from './service.js';

export const conversationsController = {
  /**
   * Handle GET /api/v1/conversations
   */
  async listConversations(req, res) {
    const { limit, cursor } = req.query;
    const userId = req.user.id;

    const result = await conversationsService.listConversations({
      userId,
      limit,
      cursor,
    });

    return res.status(200).json(result);
  },
};
