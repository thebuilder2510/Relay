import { z } from 'zod';

export const createGroupSchema = z.object({
  name: z
    .string({ required_error: 'Group name is required' })
    .trim()
    .min(1, 'Group name cannot be empty')
    .max(100, 'Group name cannot exceed 100 characters'),
  memberIds: z.array(z.string().uuid('Invalid member ID format')).optional().default([]),
});

export const addMemberSchema = z.object({
  userId: z.string({ required_error: 'userId is required' }).uuid('Invalid userId format'),
});

export const updateRoleSchema = z.object({
  role: z.enum(['ADMIN', 'MEMBER'], {
    required_error: 'Role is required',
    invalid_type_error: "Role must be either 'ADMIN' or 'MEMBER'",
  }),
});

export const groupParamsSchema = z.object({
  groupId: z.string({ required_error: 'groupId is required' }).uuid('Invalid groupId format'),
});

export const groupMemberParamsSchema = z.object({
  groupId: z.string({ required_error: 'groupId is required' }).uuid('Invalid groupId format'),
  userId: z.string({ required_error: 'userId is required' }).uuid('Invalid userId format'),
});

export const listGroupMessagesSchema = z.object({
  limit: z.coerce
    .number()
    .int('Limit must be an integer')
    .min(1, 'Limit must be at least 1')
    .max(100, 'Limit cannot exceed 100')
    .default(50),
  before: z.string().optional(),
});
