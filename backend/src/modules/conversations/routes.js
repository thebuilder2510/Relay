import { Router } from 'express';
import { conversationsController } from './controller.js';
import { listConversationsSchema } from './validator.js';
import { authenticate } from '../../core/middleware/authenticate.js';
import { validateQuery } from '../../core/middleware/validate.js';
import { asyncHandler } from '../../core/utils/asyncHandler.js';

export const conversationsRouter = Router();

// GET /api/v1/conversations
conversationsRouter.get(
  '/',
  authenticate,
  validateQuery(listConversationsSchema),
  asyncHandler(conversationsController.listConversations)
);
