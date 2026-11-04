import { pool } from '../../config/db.js';

export const authRepository = {
  /**
   * Insert a new user record.
   *
   * @param {Object} params
   * @param {string} params.name
   * @param {string} params.number - Normalized E.164 phone number
   * @param {string} params.passwordHash - Encoded Argon2id hash
   * @returns {Promise<Object>} Created user row
   */
  async create({ name, number, passwordHash }) {
    const query = `
      INSERT INTO users (name, number, password_hash)
      VALUES ($1, $2, $3)
      RETURNING id, name, number, created_at, updated_at;
    `;
    const { rows } = await pool.query(query, [name, number, passwordHash]);
    return rows[0];
  },

  /**
   * Find a user by normalized E.164 phone number.
   *
   * @param {string} number
   * @returns {Promise<Object|null>} User row or null if not found
   */
  async findByNumber(number) {
    const query = `
      SELECT id, name, number, password_hash, created_at, updated_at
      FROM users
      WHERE number = $1;
    `;
    const { rows } = await pool.query(query, [number]);
    return rows[0] || null;
  },

  /**
   * Find a user by UUID.
   *
   * @param {string} id
   * @returns {Promise<Object|null>} User row or null if not found
   */
  async findById(id) {
    const query = `
      SELECT id, name, number, created_at, updated_at
      FROM users
      WHERE id = $1;
    `;
    const { rows } = await pool.query(query, [id]);
    return rows[0] || null;
  },
};
