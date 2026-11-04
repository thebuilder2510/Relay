import { authRepository } from './repository.js';
import { hashPassword, verifyPassword } from '../../core/utils/password.js';
import { signToken } from '../../core/utils/jwt.js';
import { AppError } from '../../core/errors/appError.js';
import { ERROR_CODES } from '../../core/errors/errorCodes.js';

/**
 * Pre-computed, valid Argon2id dummy hash generated with approved Relay V1 parameters
 * (19456 KiB memory, 2 time cost, 1 parallelism).
 * Used to reduce timing differences between non-existent user and incorrect password flows
 * without adding asynchronous overhead to application startup.
 */
export const DUMMY_ARGON2_HASH =
  '$argon2id$v=19$m=19456,t=2,p=1$7TsE4DF0txp3Me6enCWYOA$fnxaL1CLDs2IctPNj0YjusE5QhsNbGhOyErfwDoFhH8';

export const DUMMY_ARGON2_PASSWORD = 'relay-dummy-auth-password';

export const authService = {
  /**
   * Register a new user.
   *
   * @param {Object} params
   * @param {string} params.name
   * @param {string} params.number - Normalized E.164 phone number
   * @param {string} params.password - Raw plain-text password
   * @returns {Promise<{ user: Object, token: string }>}
   */
  async signup({ name, number, password }) {
    const passwordHash = await hashPassword(password);

    let user;
    try {
      user = await authRepository.create({
        name,
        number,
        passwordHash,
      });
    } catch (err) {
      // Map specific phone-number unique constraint violation to 409 CONFLICT
      if (err.code === '23505' && err.constraint === 'users_number_key') {
        throw new AppError(
          409,
          ERROR_CODES.CONFLICT,
          'Phone number is already registered'
        );
      }
      throw err;
    }

    const token = signToken(user.id);
    return { user, token };
  },

  /**
   * Authenticate a user with phone number and password.
   *
   * @param {Object} params
   * @param {string} params.number - Normalized E.164 phone number
   * @param {string} params.password - Raw plain-text password
   * @returns {Promise<{ user: Object, token: string }>}
   */
  async signin({ number, password }) {
    const user = await authRepository.findByNumber(number);

    if (!user) {
      // Execute Argon2 verification against static dummy hash to reduce timing differential
      await verifyPassword(DUMMY_ARGON2_HASH, password);
      throw new AppError(
        401,
        ERROR_CODES.UNAUTHENTICATED,
        'Invalid phone number or password'
      );
    }

    const isMatch = await verifyPassword(user.password_hash, password);
    if (!isMatch) {
      throw new AppError(
        401,
        ERROR_CODES.UNAUTHENTICATED,
        'Invalid phone number or password'
      );
    }

    const token = signToken(user.id);
    return { user, token };
  },

  /**
   * Retrieve current authenticated user profile.
   *
   * @param {string} userId - Authenticated user UUID
   * @returns {Promise<Object>}
   * @throws {AppError} 404 NOT_FOUND if account does not exist
   */
  async me(userId) {
    const user = await authRepository.findById(userId);
    if (!user) {
      throw new AppError(
        404,
        ERROR_CODES.NOT_FOUND,
        'User not found'
      );
    }
    return user;
  },
};
