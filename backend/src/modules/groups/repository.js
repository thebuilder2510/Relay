import { pool } from '../../config/db.js';

export const groupsRepository = {
  /**
   * Acquire exclusive row-level lock on the parent group.
   * Serializes all concurrent membership modifications on this group.
   *
   * @param {import('pg').PoolClient} client - Active transaction client
   * @param {string} groupId - Group UUID
   * @returns {Promise<Object|null>} Group row if found, null otherwise
   */
  async lockGroup(client, groupId) {
    const query = `
      SELECT id, name, created_by, created_at
      FROM groups
      WHERE id = $1
      FOR UPDATE;
    `;
    const { rows } = await client.query(query, [groupId]);
    return rows[0] || null;
  },

  /**
   * Get caller's membership and role in a group.
   *
   * @param {import('pg').Pool|import('pg').PoolClient} executor - DB client or pool
   * @param {string} groupId - Group UUID
   * @param {string} userId - User UUID
   * @returns {Promise<Object|null>} Membership row with role if found
   */
  async getMembership(executor, groupId, userId) {
    const query = `
      SELECT group_id, user_id, role, joined_at
      FROM group_members
      WHERE group_id = $1 AND user_id = $2;
    `;
    const { rows } = await executor.query(query, [groupId, userId]);
    return rows[0] || null;
  },

  /**
   * Insert a new group row.
   *
   * @param {import('pg').PoolClient} client - Active transaction client
   * @param {Object} params
   * @param {string} params.name - Group name
   * @param {string} params.createdBy - Creator user UUID
   * @returns {Promise<Object>} Created group row
   */
  async createGroup(client, { name, createdBy }) {
    const query = `
      INSERT INTO groups (name, created_by)
      VALUES ($1, $2)
      RETURNING id, name, created_by, created_at;
    `;
    const { rows } = await client.query(query, [name, createdBy]);
    return rows[0];
  },

  /**
   * Insert a single group member row.
   *
   * @param {import('pg').PoolClient} client - Active transaction client
   * @param {Object} params
   * @param {string} params.groupId - Group UUID
   * @param {string} params.userId - Member user UUID
   * @param {'ADMIN'|'MEMBER'} params.role - Member role
   * @returns {Promise<Object>} Inserted member row
   */
  async insertGroupMember(client, { groupId, userId, role }) {
    const query = `
      INSERT INTO group_members (group_id, user_id, role)
      VALUES ($1, $2, $3)
      RETURNING group_id, user_id, role, joined_at;
    `;
    const { rows } = await client.query(query, [groupId, userId, role]);
    return rows[0];
  },

  /**
   * Batch insert group members.
   *
   * @param {import('pg').PoolClient} client - Active transaction client
   * @param {Object} params
   * @param {string} params.groupId - Group UUID
   * @param {Array<string>} params.userIds - Array of user UUIDs
   * @param {'ADMIN'|'MEMBER'} params.role - Role to assign
   * @returns {Promise<Array<Object>>} Inserted member rows
   */
  async insertGroupMembersBatch(client, { groupId, userIds, role }) {
    if (!userIds || userIds.length === 0) return [];
    const query = `
      INSERT INTO group_members (group_id, user_id, role)
      SELECT $1, unnest($2::uuid[]), $3
      RETURNING group_id, user_id, role, joined_at;
    `;
    const { rows } = await client.query(query, [groupId, userIds, role]);
    return rows;
  },

  /**
   * Verify which of the provided user UUIDs exist in the users table.
   *
   * @param {import('pg').PoolClient|import('pg').Pool} executor
   * @param {Array<string>} userIds - Array of user UUIDs
   * @returns {Promise<Array<string>>} Array of existing user UUIDs
   */
  async verifyUsersExist(executor, userIds) {
    if (!userIds || userIds.length === 0) return [];
    const query = `
      SELECT id
      FROM users
      WHERE id = ANY($1::uuid[]);
    `;
    const { rows } = await executor.query(query, [userIds]);
    return rows.map((r) => r.id);
  },

  /**
   * Check if a single user exists.
   *
   * @param {import('pg').PoolClient|import('pg').Pool} executor
   * @param {string} userId - User UUID
   * @returns {Promise<boolean>} True if user exists
   */
  async checkUserExists(executor, userId) {
    const query = `
      SELECT id
      FROM users
      WHERE id = $1;
    `;
    const { rows } = await executor.query(query, [userId]);
    return rows.length > 0;
  },

  /**
   * List groups where a given user is a member, ordered newest first.
   *
   * @param {string} userId - User UUID
   * @returns {Promise<Array<Object>>} List of groups with caller's role
   */
  async listGroupsByUserId(userId) {
    const query = `
      SELECT g.id, g.name, gm.role
      FROM group_members gm
      JOIN groups g ON g.id = gm.group_id
      WHERE gm.user_id = $1
      ORDER BY g.created_at DESC;
    `;
    const { rows } = await pool.query(query, [userId]);
    return rows;
  },

  /**
   * Get basic group details by ID.
   *
   * @param {string} groupId - Group UUID
   * @returns {Promise<Object|null>} Group row or null
   */
  async getGroupById(groupId) {
    const query = `
      SELECT id, name, created_at
      FROM groups
      WHERE id = $1;
    `;
    const { rows } = await pool.query(query, [groupId]);
    return rows[0] || null;
  },

  /**
   * Get all members of a group with user display names, ordered by joined_at.
   *
   * @param {string} groupId - Group UUID
   * @returns {Promise<Array<Object>>} Members list
   */
  async getGroupMembers(groupId) {
    const query = `
      SELECT u.id AS "userId", u.name, gm.role, gm.joined_at
      FROM group_members gm
      JOIN users u ON u.id = gm.user_id
      WHERE gm.group_id = $1
      ORDER BY gm.joined_at ASC;
    `;
    const { rows } = await pool.query(query, [groupId]);
    return rows;
  },

  /**
   * Count total members currently in a group.
   *
   * @param {import('pg').PoolClient|import('pg').Pool} executor
   * @param {string} groupId - Group UUID
   * @returns {Promise<number>} Count of members
   */
  async countMembers(executor, groupId) {
    const query = `
      SELECT count(*)::int AS count
      FROM group_members
      WHERE group_id = $1;
    `;
    const { rows } = await executor.query(query, [groupId]);
    return rows[0].count;
  },

  /**
   * Count total admins currently in a group.
   *
   * @param {import('pg').PoolClient|import('pg').Pool} executor
   * @param {string} groupId - Group UUID
   * @returns {Promise<number>} Count of admins
   */
  async countAdmins(executor, groupId) {
    const query = `
      SELECT count(*)::int AS count
      FROM group_members
      WHERE group_id = $1 AND role = 'ADMIN';
    `;
    const { rows } = await executor.query(query, [groupId]);
    return rows[0].count;
  },

  /**
   * Remove a member from a group.
   *
   * @param {import('pg').PoolClient} client - Active transaction client
   * @param {string} groupId - Group UUID
   * @param {string} userId - User UUID
   * @returns {Promise<number>} Number of deleted rows
   */
  async removeMember(client, groupId, userId) {
    const query = `
      DELETE FROM group_members
      WHERE group_id = $1 AND user_id = $2;
    `;
    const { rowCount } = await client.query(query, [groupId, userId]);
    return rowCount;
  },

  /**
   * Update a member's role in a group.
   *
   * @param {import('pg').PoolClient} client - Active transaction client
   * @param {string} groupId - Group UUID
   * @param {string} userId - User UUID
   * @param {'ADMIN'|'MEMBER'} role - New role
   * @returns {Promise<Object>} Updated member row
   */
  async updateMemberRole(client, groupId, userId, role) {
    const query = `
      UPDATE group_members
      SET role = $3
      WHERE group_id = $1 AND user_id = $2
      RETURNING group_id, user_id, role;
    `;
    const { rows } = await client.query(query, [groupId, userId, role]);
    return rows[0];
  },

  /**
   * Delete a group by ID.
   * Relies on PostgreSQL foreign keys `ON DELETE CASCADE` to delete all
   * rows in `group_members` and `group_messages`.
   *
   * @param {import('pg').PoolClient} client - Active transaction client
   * @param {string} groupId - Group UUID
   * @returns {Promise<number>} Number of deleted rows
   */
  async deleteGroup(client, groupId) {
    const query = `
      DELETE FROM groups
      WHERE id = $1;
    `;
    const { rowCount } = await client.query(query, [groupId]);
    return rowCount;
  },
};
