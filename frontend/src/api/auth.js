import apiClient from './client';

/**
 * Authentication API Service
 * Encapsulates all REST calls to /api/v1/auth
 */
export const authApi = {
  /**
   * Authenticate with phone number and password.
   * Returns { user: { id, name, number } }
   */
  async signin({ number, password }) {
    return apiClient.post('/auth/signin', { number, password });
  },

  /**
   * Register a new user account.
   * On success (201), backend sets HttpOnly session cookie and returns { user: { id, name, number } }.
   */
  async signup({ name, number, password }) {
    return apiClient.post('/auth/signup', { name, number, password });
  },

  /**
   * Sign out current user.
   * Clears HttpOnly session cookie on backend. Returns 204 No Content.
   */
  async signout() {
    return apiClient.post('/auth/signout');
  },

  /**
   * Retrieve current authenticated user profile.
   * Returns { user: { id, name, number } }
   */
  async getMe() {
    return apiClient.get('/auth/me');
  },
};

export default authApi;
