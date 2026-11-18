import React, { createContext, useState, useEffect, useRef, useCallback } from 'react';
import { authApi } from '../api/auth';
import { resetSessionExpiryGate } from '../api/client';

export const AuthContext = createContext(null);

/**
 * Session States:
 * - 'loading': initial session check or retry in progress
 * - 'authenticated': valid verified session exists
 * - 'unauthenticated': confirmed absence of valid session (401 or 404)
 * - 'unavailable': backend or network unreachable during session check
 */
export function AuthProvider({ children }) {
  const [sessionStatus, setSessionStatus] = useState('loading');
  const [user, setUser] = useState(null);
  const [sessionNotice, setSessionNotice] = useState(null);
  const [unavailableError, setUnavailableError] = useState(null);

  // Request-generation counter to prevent stale asynchronous session-recovery
  // requests from overwriting newer login, logout, or checkSession states.
  const checkSessionGenRef = useRef(0);

  /**
   * Session Recovery: Verifies session validity against GET /api/v1/auth/me
   */
  const checkSession = useCallback(async () => {
    const currentGen = ++checkSessionGenRef.current;
    setSessionStatus('loading');
    setUnavailableError(null);

    try {
      const data = await authApi.getMe();
      if (currentGen !== checkSessionGenRef.current) return;

      setUser(data.user);
      setSessionStatus('authenticated');
      resetSessionExpiryGate();
    } catch (err) {
      if (currentGen !== checkSessionGenRef.current) return;

      const status = err.status || 0;
      if (status === 401) {
        // Missing, expired, or invalid cookie
        setUser(null);
        setSessionStatus('unauthenticated');
      } else if (status === 404) {
        // User account deleted from database
        setUser(null);
        setSessionStatus('unauthenticated');
        setSessionNotice('Your account no longer exists. Please register or contact support.');
      } else {
        // 5xx, 503 DEPENDENCY_UNAVAILABLE, TIMEOUT, or NETWORK_ERROR
        setUser(null);
        setSessionStatus('unavailable');
        setUnavailableError(err);
      }
    }
  }, []);

  // Boot check on mount
  useEffect(() => {
    checkSession();
  }, [checkSession]);

  // Global session-expiration event listener
  useEffect(() => {
    function handleSessionExpired() {
      // Invalidate in-flight checks
      checkSessionGenRef.current++;
      setUser(null);
      setSessionStatus('unauthenticated');
      setSessionNotice('Your session has expired. Please sign in again.');
    }

    if (typeof window !== 'undefined') {
      window.addEventListener('relay:auth-expired', handleSessionExpired);
      return () => {
        window.removeEventListener('relay:auth-expired', handleSessionExpired);
      };
    }
  }, []);

  /**
   * Login with phone and password
   */
  const login = async ({ number, password }) => {
    // Invalidate any in-flight checkSession calls
    checkSessionGenRef.current++;

    const data = await authApi.signin({ number, password });
    setUser(data.user);
    setSessionStatus('authenticated');
    setSessionNotice(null);
    setUnavailableError(null);
    resetSessionExpiryGate();
    return data.user;
  };

  /**
   * Register a new account
   */
  const register = async ({ name, number, password }) => {
    // Invalidate any in-flight checkSession calls
    checkSessionGenRef.current++;

    const data = await authApi.signup({ name, number, password });
    setUser(data.user);
    setSessionStatus('authenticated');
    setSessionNotice(null);
    setUnavailableError(null);
    resetSessionExpiryGate();
    return data.user;
  };

  /**
   * Logout current session
   * On failure (429, 5xx, network failure), preserves existing state and throws.
   */
  const logout = async () => {
    checkSessionGenRef.current++;
    await authApi.signout();
    setUser(null);
    setSessionStatus('unauthenticated');
    setSessionNotice(null);
    resetSessionExpiryGate();
  };

  /**
   * Forced local logout when network error prevents server communication
   * and user chooses to wipe local session anyway.
   */
  const forceLocalLogout = () => {
    checkSessionGenRef.current++;
    setUser(null);
    setSessionStatus('unauthenticated');
    setSessionNotice(null);
    resetSessionExpiryGate();
  };

  const clearSessionNotice = () => setSessionNotice(null);

  const value = {
    user,
    sessionStatus,
    isLoading: sessionStatus === 'loading',
    isAuthenticated: sessionStatus === 'authenticated',
    isUnavailable: sessionStatus === 'unavailable',
    sessionNotice,
    unavailableError,
    login,
    register,
    logout,
    forceLocalLogout,
    checkSession,
    clearSessionNotice,
  };

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}
