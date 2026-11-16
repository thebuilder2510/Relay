import { z } from 'zod';
import { READ_IDS_MAX } from '../modules/messages/constants.js';

export { READ_IDS_MAX };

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
 * Strict validation schema for inbound send_group_message payload.
 * Enforces client-generated id, groupId UUID, and non-empty content <= 4000 Unicode characters.
 * Does NOT trim content, preserving leading/trailing whitespace verbatim.
 */
export const sendGroupMessagePayloadSchema = z
  .object({
    id: z
      .string({ required_error: 'id is required' })
      .uuid('id must be a valid UUID'),
    groupId: z
      .string({ required_error: 'groupId is required' })
      .uuid('groupId must be a valid UUID'),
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
 * Formats an outbound receive_group_message notification frame for recipients.
 *
 * @param {Object} params
 * @param {string} params.id - Message UUID
 * @param {string} params.groupId - Group UUID
 * @param {string} params.groupName - Group display name
 * @param {string} params.from - Sender user UUID
 * @param {string} params.name - Sender display name
 * @param {string} params.content - Message content
 * @param {string} params.createdAt - ISO-8601 UTC creation timestamp
 * @returns {string} Serialized JSON receive_group_message frame
 */
export function formatWsReceiveGroupMessage({
  id,
  groupId,
  groupName,
  from,
  name,
  content,
  createdAt,
}) {
  return JSON.stringify({
    type: 'receive_group_message',
    payload: {
      id,
      groupId,
      groupName,
      from,
      name,
      content,
      createdAt,
    },
  });
}

/**
 * Validates that a string is a valid ISO-8601 UTC timestamp ending in Z,
 * with valid calendar date and time components, supporting 0 to 6 fractional digits.
 *
 * @param {string} val
 * @returns {boolean}
 */
export function isValidIsoUtcTimestamp(val) {
  if (typeof val !== 'string') return false;

  // Strict format check: YYYY-MM-DDTHH:mm:ss[.SSSSSS]Z (1 to 6 fractional digits)
  const match = val.match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(\.\d{1,6})?Z$/);
  if (!match) return false;

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);

  if (year < 1) return false;
  if (month < 1 || month > 12) return false;
  if (hour < 0 || hour > 23) return false;
  if (minute < 0 || minute > 59) return false;
  if (second < 0 || second > 59) return false;

  // Verify calendar rollover (e.g. Feb 30, non-leap Feb 29)
  // Date.UTC(year) adds 1900 if 0 <= year <= 99; use setUTCFullYear(year) to handle 0001-0099 accurately.
  const d = new Date(Date.UTC(2000, month - 1, day, hour, minute, second));
  d.setUTCFullYear(year);
  return (
    d.getUTCFullYear() === year &&
    d.getUTCMonth() === month - 1 &&
    d.getUTCDate() === day &&
    d.getUTCHours() === hour &&
    d.getUTCMinutes() === minute &&
    d.getUTCSeconds() === second
  );
}

/**
 * Zod schema for ISO-8601 UTC timestamps with calendar accuracy and microsecond support.
 */
export const isoUtcTimestampSchema = z
  .string({ required_error: 'timestamp is required' })
  .refine(
    (val) => isValidIsoUtcTimestamp(val),
    'Must be a valid ISO-8601 UTC timestamp ending in Z with a valid calendar date and time'
  );

/**
 * Common envelope schema for Redis Pub/Sub events.
 */
export const pubSubEnvelopeSchema = z
  .object({
    event: z.string().min(1, 'event cannot be empty'),
    version: z.literal(1),
    occurredAt: isoUtcTimestampSchema,
    payload: z.record(z.unknown()),
  })
  .strict();

/**
 * Schema for the payload of a 'message.created' Redis Pub/Sub event.
 */
export const messageCreatedPayloadSchema = z
  .object({
    recipientUserId: z.string().uuid('recipientUserId must be a valid UUID'),
    message: z
      .object({
        id: z.string().uuid('id must be a valid UUID'),
        from: z.string().uuid('from must be a valid UUID'),
        name: z.string(),
        content: z.string().min(1),
        createdAt: isoUtcTimestampSchema,
      })
      .strict(),
  })
  .strict();

/**
 * Formats a versioned message.created Pub/Sub event envelope for Redis publication.
 *
 * @param {Object} params
 * @param {string} params.recipientUserId - Target recipient user UUID
 * @param {Object} params.message - Direct message DTO
 * @returns {string} Serialized JSON envelope
 */
export function formatPubSubMessageCreated({ recipientUserId, message }) {
  return JSON.stringify({
    event: 'message.created',
    version: 1,
    occurredAt: new Date().toISOString(),
    payload: {
      recipientUserId,
      message: {
        id: message.id,
        from: message.from,
        name: message.name,
        content: message.content,
        createdAt: message.createdAt,
      },
    },
  });
}

/**
 * Schema for the payload of a 'group_message.created' Redis Pub/Sub event.
 */
export const groupMessageCreatedPayloadSchema = z
  .object({
    recipientUserIds: z.array(z.string().uuid('recipientUserId must be a valid UUID')),
    message: z
      .object({
        id: z.string().uuid('id must be a valid UUID'),
        groupId: z.string().uuid('groupId must be a valid UUID'),
        groupName: z.string(),
        from: z.string().uuid('from must be a valid UUID'),
        name: z.string(),
        content: z.string().min(1),
        createdAt: isoUtcTimestampSchema,
      })
      .strict(),
  })
  .strict();

/**
 * Formats a versioned group_message.created Pub/Sub event envelope for Redis publication.
 *
 * @param {Object} params
 * @param {Array<string>} params.recipientUserIds - Target recipient user UUIDs
 * @param {Object} params.message - Group message payload
 * @returns {string} Serialized JSON envelope
 */
export function formatPubSubGroupMessageCreated({ recipientUserIds, message }) {
  return JSON.stringify({
    event: 'group_message.created',
    version: 1,
    occurredAt: new Date().toISOString(),
    payload: {
      recipientUserIds,
      message: {
        id: message.id,
        groupId: message.groupId,
        groupName: message.groupName,
        from: message.from,
        name: message.name,
        content: message.content,
        createdAt: message.createdAt,
      },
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

/**
 * Strict validation schema for inbound typing and stop_typing payload.
 */
export const directTypingPayloadSchema = z
  .object({
    to: z
      .string({ required_error: 'to is required' })
      .uuid('to must be a valid UUID'),
  })
  .strict();

/**
 * Strict validation schema for inbound group_typing and group_stop_typing payload.
 */
export const groupTypingPayloadSchema = z
  .object({
    groupId: z
      .string({ required_error: 'groupId is required' })
      .uuid('groupId must be a valid UUID'),
  })
  .strict();

/**
 * Formats an outbound direct typing notification frame.
 *
 * @param {Object} params
 * @param {string} params.userId - Initiating sender user UUID
 * @returns {string} Serialized JSON frame
 */
export function formatWsTyping({ userId }) {
  return JSON.stringify({
    type: 'typing',
    payload: { userId },
  });
}

/**
 * Formats an outbound direct stop_typing notification frame.
 *
 * @param {Object} params
 * @param {string} params.userId - Initiating sender user UUID
 * @returns {string} Serialized JSON frame
 */
export function formatWsStopTyping({ userId }) {
  return JSON.stringify({
    type: 'stop_typing',
    payload: { userId },
  });
}

/**
 * Formats an outbound group typing notification frame.
 *
 * @param {Object} params
 * @param {string} params.groupId - Group UUID
 * @param {string} params.userId - Initiating sender user UUID
 * @returns {string} Serialized JSON frame
 */
export function formatWsGroupTyping({ groupId, userId }) {
  return JSON.stringify({
    type: 'group_typing',
    payload: { groupId, userId },
  });
}

/**
 * Formats an outbound group stop_typing notification frame.
 *
 * @param {Object} params
 * @param {string} params.groupId - Group UUID
 * @param {string} params.userId - Initiating sender user UUID
 * @returns {string} Serialized JSON frame
 */
export function formatWsGroupStopTyping({ groupId, userId }) {
  return JSON.stringify({
    type: 'group_stop_typing',
    payload: { groupId, userId },
  });
}

/**
 * Schema for the payload of a direct typing/stop_typing Redis Pub/Sub event.
 */
export const directTypingPubSubPayloadSchema = z
  .object({
    recipientUserId: z.string().uuid('recipientUserId must be a valid UUID'),
    userId: z.string().uuid('userId must be a valid UUID'),
  })
  .strict();

/**
 * Formats a versioned direct typing Pub/Sub event envelope for Redis publication.
 *
 * @param {Object} params
 * @param {'typing'|'stop_typing'} params.event - Event name
 * @param {string} params.recipientUserId - Target recipient user UUID
 * @param {string} params.userId - Initiator sender user UUID
 * @returns {string} Serialized JSON envelope
 */
export function formatPubSubDirectTyping({ event, recipientUserId, userId }) {
  return JSON.stringify({
    event,
    version: 1,
    occurredAt: new Date().toISOString(),
    payload: {
      recipientUserId,
      userId,
    },
  });
}

/**
 * Schema for the payload of a group_typing/group_stop_typing Redis Pub/Sub event.
 */
export const groupTypingPubSubPayloadSchema = z
  .object({
    recipientUserIds: z.array(z.string().uuid('recipientUserId must be a valid UUID')),
    groupId: z.string().uuid('groupId must be a valid UUID'),
    userId: z.string().uuid('userId must be a valid UUID'),
  })
  .strict();

/**
 * Formats a versioned group typing Pub/Sub event envelope for Redis publication.
 *
 * @param {Object} params
 * @param {'group_typing'|'group_stop_typing'} params.event - Event name
 * @param {Array<string>} params.recipientUserIds - Target recipient user UUIDs
 * @param {string} params.groupId - Group UUID
 * @param {string} params.userId - Initiator sender user UUID
 * @returns {string} Serialized JSON envelope
 */
export function formatPubSubGroupTyping({ event, recipientUserIds, groupId, userId }) {
  return JSON.stringify({
    event,
    version: 1,
    occurredAt: new Date().toISOString(),
    payload: {
      recipientUserIds,
      groupId,
      userId,
    },
  });
}

/**
 * Strict schema for the payload of a 'membership.invalidated' Redis Pub/Sub event.
 * Canonical payload contains strictly groupId.
 */
export const membershipInvalidatedPayloadSchema = z
  .object({
    groupId: z.string().uuid('groupId must be a valid UUID'),
  })
  .strict();

/**
 * Formats a versioned membership.invalidated Pub/Sub event envelope for Redis publication.
 *
 * @param {Object} params
 * @param {string} params.groupId - Group UUID
 * @returns {string} Serialized JSON envelope
 */
export function formatPubSubMembershipInvalidated({ groupId }) {
  return JSON.stringify({
    event: 'membership.invalidated',
    version: 1,
    occurredAt: new Date().toISOString(),
    payload: {
      groupId,
    },
  });
}

/**
 * Strict schema for inbound read_messages event payload.
 * Enforces recipient UUID, bounded unique messageIds array (1 to READ_IDS_MAX).
 */
export const readMessagesPayloadSchema = z
  .object({
    to: z
      .string({ required_error: 'to is required' })
      .uuid('to must be a valid UUID'),
    messageIds: z
      .array(z.string().uuid('messageIds items must be valid UUIDs'), {
        required_error: 'messageIds is required',
      })
      .min(1, 'messageIds must contain at least 1 message ID'),
  })
  .strict()
  .refine(
    (data) => new Set(data.messageIds).size <= READ_IDS_MAX,
    {
      message: `Cannot specify more than ${READ_IDS_MAX} unique message IDs`,
      path: ['messageIds'],
    }
  );

/**
 * Formats a direct success ACK frame for read_messages.
 *
 * @param {Object} params
 * @param {string} params.requestId - Client request UUID
 * @param {Array<string>} [params.messageIds=[]] - IDs actually updated by the database
 * @returns {string} Serialized JSON frame
 */
export function formatWsReadMessagesAck({ requestId, messageIds = [] }) {
  return JSON.stringify({
    type: 'ack',
    requestId,
    payload: {
      event: 'read_messages',
      status: 'ok',
      messageIds,
    },
  });
}

/**
 * Formats an outbound delivered_messages notification frame for the original sender.
 *
 * @param {Object} params
 * @param {Array<string>} params.messageIds - Message UUIDs newly delivered
 * @returns {string} Serialized JSON frame
 */
export function formatWsDeliveredMessages({ messageIds }) {
  return JSON.stringify({
    type: 'delivered_messages',
    payload: {
      messageIds,
    },
  });
}

/**
 * Formats an outbound read_messages notification frame for the original sender.
 *
 * @param {Object} params
 * @param {Array<string>} params.messageIds - Message UUIDs newly read
 * @returns {string} Serialized JSON frame
 */
export function formatWsReadMessages({ messageIds }) {
  return JSON.stringify({
    type: 'read_messages',
    payload: {
      messageIds,
    },
  });
}

/**
 * Strict schema for the payload of receipt Redis Pub/Sub events (delivered_messages / read_messages).
 */
export const receiptPubSubPayloadSchema = z
  .object({
    recipientUserId: z.string().uuid('recipientUserId must be a valid UUID'),
    messageIds: z.array(z.string().uuid('messageId must be a valid UUID')).min(1),
  })
  .strict();

/**
 * Formats a versioned delivered_messages Pub/Sub event envelope for Redis publication.
 *
 * @param {Object} params
 * @param {string} params.recipientUserId - Original sender UUID to receive the notification
 * @param {Array<string>} params.messageIds - Message UUIDs newly delivered
 * @returns {string} Serialized JSON envelope
 */
export function formatPubSubDeliveredMessages({ recipientUserId, messageIds }) {
  return JSON.stringify({
    event: 'delivered_messages',
    version: 1,
    occurredAt: new Date().toISOString(),
    payload: {
      recipientUserId,
      messageIds,
    },
  });
}
/**
 * Formats a versioned read_messages Pub/Sub event envelope for Redis publication.
 *
 * @param {Object} params
 * @param {string} params.recipientUserId - Original sender UUID to receive the notification
 * @param {Array<string>} params.messageIds - Message UUIDs newly read
 * @returns {string} Serialized JSON envelope
 */
export function formatPubSubReadMessages({ recipientUserId, messageIds }) {
  return JSON.stringify({
    event: 'read_messages',
    version: 1,
    occurredAt: new Date().toISOString(),
    payload: {
      recipientUserId,
      messageIds,
    },
  });
}

/**
 * Strict schema for presence Pub/Sub event payloads.
 */
export const presencePubSubPayloadSchema = z
  .object({
    userId: z.string().uuid('userId must be a valid UUID'),
  })
  .strict();

/**
 * Formats a versioned presence.online Pub/Sub event envelope for Redis publication.
 *
 * @param {Object} params
 * @param {string} params.userId - Online user UUID
 * @returns {string} Serialized JSON envelope
 */
export function formatPubSubPresenceOnline({ userId }) {
  return JSON.stringify({
    event: 'presence.online',
    version: 1,
    occurredAt: new Date().toISOString(),
    payload: {
      userId,
    },
  });
}

/**
 * Formats a versioned presence.offline Pub/Sub event envelope for Redis publication.
 *
 * @param {Object} params
 * @param {string} params.userId - Offline user UUID
 * @returns {string} Serialized JSON envelope
 */
export function formatPubSubPresenceOffline({ userId }) {
  return JSON.stringify({
    event: 'presence.offline',
    version: 1,
    occurredAt: new Date().toISOString(),
    payload: {
      userId,
    },
  });
}

/**
 * Formats an outbound online_users snapshot frame for connecting clients.
 *
 * @param {Object} params
 * @param {Array<string>} params.users - List of active user UUIDs
 * @returns {string} Serialized JSON frame
 */
export function formatWsOnlineUsers({ users }) {
  return JSON.stringify({
    type: 'online_users',
    payload: {
      users,
    },
  });
}

/**
 * Formats an outbound real-time online transition frame.
 *
 * @param {Object} params
 * @param {string} params.userId - Online user UUID
 * @returns {string} Serialized JSON frame
 */
export function formatWsOnline({ userId }) {
  return JSON.stringify({
    type: 'online',
    payload: {
      userId,
    },
  });
}

/**
 * Formats an outbound real-time offline transition frame.
 *
 * @param {Object} params
 * @param {string} params.userId - Offline user UUID
 * @returns {string} Serialized JSON frame
 */
export function formatWsOffline({ userId }) {
  return JSON.stringify({
    type: 'offline',
    payload: {
      userId,
    },
  });
}
