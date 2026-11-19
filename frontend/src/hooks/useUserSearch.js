import { useState, useEffect, useRef, useCallback } from 'react';
import { usersApi } from '../api/users';

/**
 * Custom hook for directory user search with 300ms debounce, AbortController cancellation,
 * generation-based stale response protection, and keyset pagination.
 */
export function useUserSearch() {
  const [query, setQuery] = useState('');
  const [users, setUsers] = useState([]);
  const [nextCursor, setNextCursor] = useState(null);
  const [isLoading, setIsLoading] = useState(false);
  const [isLoadingMore, setIsLoadingMore] = useState(false);
  const [error, setError] = useState(null);

  // References for request cancellation and generation tracking
  const abortControllerRef = useRef(null);
  const searchGenRef = useRef(0);
  const debounceTimerRef = useRef(null);

  /**
   * Cleans up pending debounce timers and in-flight HTTP requests.
   * Increments the generation counter to invalidate any in-flight requests.
   */
  const abortCurrentSearch = useCallback(() => {
    searchGenRef.current++;

    if (debounceTimerRef.current) {
      clearTimeout(debounceTimerRef.current);
      debounceTimerRef.current = null;
    }
    if (abortControllerRef.current) {
      abortControllerRef.current.abort();
      abortControllerRef.current = null;
    }
  }, []);

  /**
   * Executes the actual search request against GET /api/v1/users.
   */
  const executeSearch = useCallback(async (searchTerm) => {
    const trimmed = searchTerm.trim();
    if (!trimmed) {
      setUsers([]);
      setNextCursor(null);
      setIsLoading(false);
      setError(null);
      return;
    }

    const currentGen = ++searchGenRef.current;
    setIsLoading(true);
    setError(null);

    const controller = new AbortController();
    abortControllerRef.current = controller;

    try {
      const data = await usersApi.listUsers({
        search: trimmed,
        limit: 50,
        signal: controller.signal,
      });

      // Stale response protection
      if (currentGen !== searchGenRef.current) return;

      setUsers(data.users || []);
      setNextCursor(data.page?.nextCursor || null);
    } catch (err) {
      // Discard if superseded by a newer search generation
      if (currentGen !== searchGenRef.current) return;

      // Discard if request was aborted (handles native AbortError, Axios CanceledError,
      // and centralized client normalized error objects where signal.aborted is true)
      if (
        controller.signal.aborted ||
        err?.name === 'CanceledError' ||
        err?.name === 'AbortError' ||
        err?.code === 'ERR_CANCELED'
      ) {
        return;
      }

      setError(err);
      setUsers([]);
      setNextCursor(null);
    } finally {
      if (currentGen === searchGenRef.current) {
        setIsLoading(false);
      }
    }
  }, []);

  /**
   * Watches query changes:
   * - Empty query immediately clears state and aborts.
   * - Non-empty query starts a 300ms debounce timer.
   */
  useEffect(() => {
    abortCurrentSearch();

    const trimmed = query.trim();
    if (!trimmed) {
      setUsers([]);
      setNextCursor(null);
      setIsLoading(false);
      setError(null);
      return;
    }

    debounceTimerRef.current = setTimeout(() => {
      executeSearch(trimmed);
    }, 300);

    return () => {
      abortCurrentSearch();
    };
  }, [query, executeSearch, abortCurrentSearch]);

  /**
   * Loads the next page of users using keyset pagination.
   */
  const loadMore = useCallback(async () => {
    if (!nextCursor || isLoading || isLoadingMore || !query.trim()) return;

    const currentGen = searchGenRef.current;
    setIsLoadingMore(true);

    const controller = new AbortController();
    abortControllerRef.current = controller;

    try {
      const data = await usersApi.listUsers({
        search: query.trim(),
        limit: 50,
        cursor: nextCursor,
        signal: controller.signal,
      });

      if (currentGen !== searchGenRef.current) return;

      setUsers((prev) => {
        const existingIds = new Set(prev.map((u) => u.id));
        const uniqueNew = (data.users || []).filter((u) => !existingIds.has(u.id));
        return [...prev, ...uniqueNew];
      });
      setNextCursor(data.page?.nextCursor || null);
    } catch (err) {
      if (currentGen !== searchGenRef.current) return;
      if (
        controller.signal.aborted ||
        err?.name === 'CanceledError' ||
        err?.name === 'AbortError' ||
        err?.code === 'ERR_CANCELED'
      ) {
        return;
      }

      console.warn('[useUserSearch] Failed to load more users:', err);
    } finally {
      if (currentGen === searchGenRef.current) {
        setIsLoadingMore(false);
      }
    }
  }, [nextCursor, isLoading, isLoadingMore, query]);

  /**
   * Retries the current search.
   */
  const retry = useCallback(() => {
    if (query.trim()) {
      executeSearch(query.trim());
    }
  }, [query, executeSearch]);

  /**
   * Completely resets the search state.
   */
  const clearSearch = useCallback(() => {
    abortCurrentSearch();
    setQuery('');
    setUsers([]);
    setNextCursor(null);
    setIsLoading(false);
    setIsLoadingMore(false);
    setError(null);
  }, [abortCurrentSearch]);

  return {
    query,
    setQuery,
    users,
    isLoading,
    isLoadingMore,
    error,
    hasMore: Boolean(nextCursor),
    loadMore,
    retry,
    clearSearch,
  };
}

export default useUserSearch;
