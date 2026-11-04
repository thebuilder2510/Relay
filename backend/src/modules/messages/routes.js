import { Router } from 'express';
import { messagesController } from './controller.js';
import { listMessagesSchema } from './validator.js';
import { authenticate } from '../../core/middleware/authenticate.js';
import { validateQuery } from '../../core/middleware/validate.js';
import { asyncHandler } from '../../core/utils/asyncHandler.js';

export const messagesRouter = Router();

// GET /api/v1/messages
messagesRouter.get(
  '/',
  authenticate,
  validateQuery(listMessagesSchema),
  asyncHandler(messagesController.listDirectHistory)
);
