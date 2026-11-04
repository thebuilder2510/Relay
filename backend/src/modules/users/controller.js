import { usersService } from './service.js';

export const usersController = {
  /**
   * Handle GET /api/v1/users
   */
  async list(req, res) {
    const { limit, cursor, search } = req.query;
    const currentUserId = req.user.id;

    const result = await usersService.list({
      currentUserId,
      limit,
      cursor,
      search,
    });

    return res.status(200).json(result);
  },
};
