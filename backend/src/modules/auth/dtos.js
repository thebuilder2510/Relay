/**
 * Formats a user row into the public safe User DTO.
 * Explicitly excludes password_hash, created_at, updated_at, or internal fields.
 *
 * @param {Object} user
 * @param {string} user.id
 * @param {string} user.name
 * @param {string} user.number
 * @returns {{ id: string, name: string, number: string }}
 */
export function formatUserDto(user) {
  if (!user) return null;
  return {
    id: user.id,
    name: user.name,
    number: user.number,
  };
}
