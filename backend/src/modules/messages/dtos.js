/**
 * Formats a message database row into the approved public API DTO.
 *
 * @param {Object} row - Database row from messages table
 * @returns {Object} Public message DTO with camelCase keys
 */
export function formatMessageDto(row) {
  if (!row) return null;
  return {
    id: row.id,
    senderId: row.sender_id,
    receiverId: row.receiver_id,
    content: row.content,
    createdAt:
      row.created_at instanceof Date
        ? row.created_at.toISOString()
        : row.created_at,
    deliveredAt:
      row.delivered_at instanceof Date
        ? row.delivered_at.toISOString()
        : row.delivered_at || null,
    readAt:
      row.read_at instanceof Date
        ? row.read_at.toISOString()
        : row.read_at || null,
  };
}
