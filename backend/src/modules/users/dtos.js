/**
 * Formats a user row for the public user directory.
 * Strictly includes only public profile fields: id and name.
 * Excludes phone numbers, password hashes, and internal timestamps.
 *
 * @param {Object} user
 * @param {string} user.id
 * @param {string} user.name
 * @returns {{ id: string, name: string }}
 */
export function formatUserDirectoryItem(user) {
  if (!user) return null;
  return {
    id: user.id,
    name: user.name,
  };
}
