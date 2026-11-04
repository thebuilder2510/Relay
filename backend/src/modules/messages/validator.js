import { z } from 'zod';

/**
 * Validation schema for GET /api/v1/messages query parameters.
 */
export const listMessagesSchema = z.object({
  userId: z
    .string({ required_error: 'userId query parameter is required' })
    .uuid('userId must be a valid UUID'),
  limit: z.coerce
    .number({ invalid_type_error: 'Limit must be a number' })
    .int('Limit must be an integer')
    .min(1, 'Limit must be at least 1')
    .max(100, 'Limit cannot exceed 100')
    .default(50),
  before: z.string().trim().optional(),
});
