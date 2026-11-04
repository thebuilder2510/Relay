import { z } from 'zod';

/**
 * Validation schema for GET /api/v1/users query parameters.
 */
export const listUsersSchema = z.object({
  limit: z.coerce
    .number({ invalid_type_error: 'Limit must be a number' })
    .int('Limit must be an integer')
    .min(1, 'Limit must be at least 1')
    .max(100, 'Limit cannot exceed 100')
    .default(50),
  cursor: z.string().trim().optional(),
  search: z.string().trim().max(100).optional(),
});
