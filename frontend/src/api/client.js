import axios from 'axios';

/**
 * Gate to prevent multiple simultaneous 401 responses on protected endpoints
 * from firing duplicate session expiration events or duplicate redirects.
 */
let isSessionExpiring = false;

/**
 * Resets the session expiration gate.
 * Must be called after successful login, successful registration,
 * and successful session recovery.
 */
export function resetSessionExpiryGate() {
  isSessionExpiring = false;
}

/**
 * Centralized Axios instance configured for Relay V1 REST API.
 * - Same-origin reverse proxy base: /api/v1
 * - withCredentials: true ensures HttpOnly 'token' cookie is always transmitted
 */
export const apiClient = axios.create({
  baseURL: '/api/v1',
  withCredentials: true,
  timeout: 10000,
  headers: {
    'Content-Type': 'application/json',
  },
});

/**
 * Helper to determine whether an endpoint is part of the core authentication lifecycle
 * whose 401 responses must NOT trigger global session expiration.
 */
function isAuthLifecycleUrl(url = '') {
  return (
    url.includes('/auth/signin') ||
    url.includes('/auth/signup') ||
    url.includes('/auth/signout') ||
    url.includes('/auth/me')
  );
}

// Success response unwrapping
apiClient.interceptors.response.use(
  (response) => response.data,
  (error) => {
    const status = error.response?.status || 0;
    const url = error.config?.url || '';

    // Standardize error envelope
    let appError;
    if (error.response?.data?.error) {
      appError = { ...error.response.data.error, status };
    } else {
      let code = 'NETWORK_ERROR';
      let message = 'Unable to connect to the Relay server. Please check your connection.';

      if (error.code === 'ECONNABORTED' || error.message?.includes('timeout')) {
        code = 'TIMEOUT';
        message = 'Request timed out. Please try again.';
      } else if (status >= 500) {
        code = 'INTERNAL_ERROR';
        message = 'An unexpected server error occurred.';
      }

      appError = {
        code,
        message,
        details: {},
        status,
      };
    }

    // Trigger global session expiration only on protected non-auth endpoints
    if (status === 401 && !isAuthLifecycleUrl(url)) {
      if (!isSessionExpiring) {
        isSessionExpiring = true;
        if (typeof window !== 'undefined') {
          window.dispatchEvent(new CustomEvent('relay:auth-expired'));
        }
      }
    }

    return Promise.reject(appError);
  }
);

export default apiClient;
