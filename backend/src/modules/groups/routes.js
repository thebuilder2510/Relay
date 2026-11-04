import { Router } from 'express';
import { groupsController } from './controller.js';
import {
  createGroupSchema,
  addMemberSchema,
  updateRoleSchema,
  groupParamsSchema,
  groupMemberParamsSchema,
  listGroupMessagesSchema,
} from './validator.js';
import { authenticate } from '../../core/middleware/authenticate.js';
import { validateOrigin } from '../../core/middleware/csrf.js';
import { authenticatedMutationLimiter } from '../../core/middleware/rateLimiter.js';
import { validate, validateParams, validateQuery } from '../../core/middleware/validate.js';
import { asyncHandler } from '../../core/utils/asyncHandler.js';

export const groupsRouter = Router();

// Apply authentication to all group routes
groupsRouter.use(authenticate);

// POST /api/v1/groups - Create a new group
groupsRouter.post(
  '/',
  validateOrigin,
  ...authenticatedMutationLimiter,
  validate(createGroupSchema),
  asyncHandler(groupsController.createGroup)
);

// GET /api/v1/groups - List groups caller belongs to
groupsRouter.get(
  '/',
  asyncHandler(groupsController.listGroups)
);

// GET /api/v1/groups/:groupId - Get group details and member list
groupsRouter.get(
  '/:groupId',
  validateParams(groupParamsSchema),
  asyncHandler(groupsController.getGroupDetails)
);

// GET /api/v1/groups/:groupId/messages - List group messages with keyset pagination
groupsRouter.get(
  '/:groupId/messages',
  validateParams(groupParamsSchema),
  validateQuery(listGroupMessagesSchema),
  asyncHandler(groupsController.listGroupMessages)
);

// POST /api/v1/groups/:groupId/members - Add group member
groupsRouter.post(
  '/:groupId/members',
  validateOrigin,
  ...authenticatedMutationLimiter,
  validateParams(groupParamsSchema),
  validate(addMemberSchema),
  asyncHandler(groupsController.addMember)
);

// DELETE /api/v1/groups/:groupId/members/:userId - Remove member or self-leave
groupsRouter.delete(
  '/:groupId/members/:userId',
  validateOrigin,
  ...authenticatedMutationLimiter,
  validateParams(groupMemberParamsSchema),
  asyncHandler(groupsController.removeMember)
);

// PATCH /api/v1/groups/:groupId/members/:userId - Change member role
groupsRouter.patch(
  '/:groupId/members/:userId',
  validateOrigin,
  ...authenticatedMutationLimiter,
  validateParams(groupMemberParamsSchema),
  validate(updateRoleSchema),
  asyncHandler(groupsController.updateMemberRole)
);

// DELETE /api/v1/groups/:groupId - Explicit group deletion
groupsRouter.delete(
  '/:groupId',
  validateOrigin,
  ...authenticatedMutationLimiter,
  validateParams(groupParamsSchema),
  asyncHandler(groupsController.deleteGroup)
);
