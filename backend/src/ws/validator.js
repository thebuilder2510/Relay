import { z } from 'zod';

/**
 * Common inbound WebSocket event envelope schema.
 */
export const wsEnvelopeSchema = z.object({
  type: z
    .string({ required_error: 'type is required' })
    .min(1, 'type cannot be empty')
    .regex(/^[a-z]+(_[a-z]+)*$/, 'type must be snake_case'),
  requestId: z
    .string({ required_error: 'requestId is required' })
    .uuid('requestId must be a valid UUID'),
  payload: z.record(z.unknown()).default({}),
});

/**
 * Creates a structured WebSocket protocol error envelope.
 *
 * @param {Object} params
 * @param {string|null} [params.requestId=null] - Correlated request ID
 * @param {string} params.code - Error code (e.g. INVALID_JSON, VALIDATION_ERROR, UNKNOWN_EVENT)
 * @param {string} params.message - Human-readable error description
 * @returns {string} Serialized JSON error frame
 */
export function formatWsError({ requestId = null, code, message }) {
  return JSON.stringify({
    type: 'error',
    requestId: requestId || null,
    payload: {
      code,
      message,
    },
  });
}
