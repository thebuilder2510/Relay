import { Router } from 'express';
import { usersController } from './controller.js';
import { listUsersSchema } from './validator.js';
import { authenticate } from '../../core/middleware/authenticate.js';
import { validateQuery } from '../../core/middleware/validate.js';
import { asyncHandler } from '../../core/utils/asyncHandler.js';

export const usersRouter = Router();

// GET /api/v1/users
usersRouter.get(
  '/',
  authenticate,
  validateQuery(listUsersSchema),
  asyncHandler(usersController.list)
);
