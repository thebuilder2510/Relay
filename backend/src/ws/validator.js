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
 * Strict validation schema for inbound send_message payload.
 * Enforces client-generated id, recipient UUID, and non-empty content <= 4000 Unicode characters.
 * Unknown properties (including messageId aliases) are rejected.
 */
export const sendMessagePayloadSchema = z
  .object({
    id: z
      .string({ required_error: 'id is required' })
      .uuid('id must be a valid UUID'),
    to: z
      .string({ required_error: 'to is required' })
      .uuid('to must be a valid UUID'),
    content: z
      .string({ required_error: 'content is required' })
      .refine((val) => val.trim().length > 0, {
        message: 'content cannot be empty or whitespace only',
      })
      .refine((val) => [...val].length <= 4000, {
        message: 'content cannot exceed 4000 characters',
      }),
  })
  .strict();

/**
 * Formats an outbound acknowledgment frame.
 *
 * @param {Object} params
 * @param {string} params.requestId - Correlated client request ID
 * @param {string} [params.event='send_message'] - Event name being acknowledged
 * @param {string} [params.status='accepted'] - Status (e.g. accepted)
 * @param {string} params.messageId - Accepted message UUID
 * @returns {string} Serialized JSON ACK frame
 */
export function formatWsAck({
  requestId,
  event = 'send_message',
  status = 'accepted',
  messageId,
}) {
  return JSON.stringify({
    type: 'ack',
    requestId,
    payload: {
      event,
      status,
      messageId,
    },
  });
}

/**
 * Formats an outbound receive_message notification frame for recipients.
 *
 * @param {Object} params
 * @param {string} params.id - Message UUID
 * @param {string} params.from - Sender user UUID
 * @param {string} params.name - Sender display name
 * @param {string} params.content - Message content
 * @param {string} params.createdAt - ISO-8601 UTC creation timestamp
 * @returns {string} Serialized JSON receive_message frame
 */
export function formatWsReceiveMessage({ id, from, name, content, createdAt }) {
  return JSON.stringify({
    type: 'receive_message',
    payload: {
      id,
      from,
      name,
      content,
      createdAt,
    },
  });
}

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
