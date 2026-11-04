/**
 * Converts a database group row to a CreateGroup response DTO.
 *
 * @param {Object} row - Database row from `groups`
 * @returns {Object} Group DTO
 */
export function toGroupCreatedDto(row) {
  return {
    group: {
      id: row.id,
      name: row.name,
      createdAt:
        row.created_at instanceof Date
          ? row.created_at.toISOString()
          : new Date(row.created_at).toISOString(),
    },
  };
}

/**
 * Converts database rows to a ListGroups response DTO.
 *
 * @param {Array<Object>} rows - Array of `{ id, name, role }`
 * @returns {Object} List DTO
 */
export function toGroupListDto(rows) {
  return {
    groups: rows.map((row) => ({
      id: row.id,
      name: row.name,
      role: row.role,
    })),
  };
}

/**
 * Converts group metadata and member rows to a GroupDetails response DTO.
 *
 * @param {Object} group - Group database row `{ id, name }`
 * @param {Array<Object>} members - Array of `{ userId, name, role }`
 * @returns {Object} GroupDetails DTO
 */
export function toGroupDetailsDto(group, members) {
  return {
    group: {
      id: group.id,
      name: group.name,
      members: members.map((m) => ({
        userId: m.userId || m.user_id,
        name: m.name,
        role: m.role,
      })),
    },
  };
}

/**
 * Converts a member row to an UpdateMemberRole response DTO.
 *
 * @param {Object} member - `{ userId, role }`
 * @returns {Object} UpdateMemberRole DTO
 */
export function toMemberUpdatedDto(member) {
  return {
    member: {
      userId: member.userId,
      role: member.role,
    },
  };
}
