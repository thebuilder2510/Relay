/**
 * Formats a joined conversation database row into the public API conversation DTO.
 *
 * @param {Object} row - Joined row from direct_conversations, users, and messages
 * @returns {Object} Public conversation DTO
 */
export function formatConversationDto(row) {
  if (!row) return null;

  return {
    id: row.id,
    otherParticipant: {
      id: row.other_user_id,
      name: row.other_user_name,
    },
    lastMessage: {
      id: row.last_message_id,
      senderId: row.msg_sender_id,
      content: row.msg_content,
      createdAt:
        row.msg_created_at ||
        (row.last_message_at instanceof Date
          ? row.last_message_at.toISOString()
          : row.last_message_at),
    },
    lastMessageAt:
      row.cursor_last_message_at ||
      (row.last_message_at instanceof Date
        ? row.last_message_at.toISOString()
        : row.last_message_at),
    createdAt:
      row.created_at instanceof Date
        ? row.created_at.toISOString()
        : row.created_at,
    updatedAt:
      row.updated_at instanceof Date
        ? row.updated_at.toISOString()
        : row.updated_at,
  };
}
