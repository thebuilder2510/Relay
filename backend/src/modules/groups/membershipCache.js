import { env } from '../../config/env.js';

/**
 * Factory creating an isolated, bounded, process-local LRU membership cache.
 * Used exclusively to optimize group-typing authorization checks.
 *
 * @param {Object} [options={}]
 * @param {number} [options.ttlMs=env.MEMBERSHIP_CACHE_TTL_MS] - Time-to-live per cache entry in ms
 * @param {number} [options.maxEntries=env.MEMBERSHIP_CACHE_MAX_ENTRIES] - Maximum group entries allowed
 * @returns {Object} MembershipCache instance
 */
export function createMembershipCache({
  ttlMs = env.MEMBERSHIP_CACHE_TTL_MS,
  maxEntries = env.MEMBERSHIP_CACHE_MAX_ENTRIES,
} = {}) {
  const cache = new Map();
  let isBypassed = false;

  return {
    /**
     * Retrieve the Set of user IDs for a group if cached and not expired.
     * Performs true LRU promotion by re-inserting the accessed key at the end.
     *
     * @param {string} groupId - Group UUID
     * @returns {Set<string>|null} Set of member user UUIDs or null on miss/bypass/expiration
     */
    get(groupId) {
      if (isBypassed) return null;

      const entry = cache.get(groupId);
      if (!entry) return null;

      if (Date.now() > entry.expiresAt) {
        cache.delete(groupId);
        return null;
      }

      // True LRU: delete and re-set moves entry to the most recently used (newest) position
      cache.delete(groupId);
      cache.set(groupId, entry);

      return entry.memberSet;
    },

    /**
     * Store or replace a group's complete member user ID Set.
     * Enforces the maximum entry bound by evicting the least recently used entry if at capacity.
     *
     * @param {string} groupId - Group UUID
     * @param {Array<string>|Set<string>} memberUserIds - Member user UUIDs
     */
    set(groupId, memberUserIds) {
      if (isBypassed) return;

      const memberSet = memberUserIds instanceof Set ? memberUserIds : new Set(memberUserIds);

      if (cache.has(groupId)) {
        cache.delete(groupId);
      } else if (cache.size >= maxEntries) {
        // Evict least recently used (first key in iteration order)
        const lruKey = cache.keys().next().value;
        if (lruKey !== undefined) {
          cache.delete(lruKey);
        }
      }

      cache.set(groupId, {
        memberSet,
        expiresAt: Date.now() + ttlMs,
      });
    },

    /**
     * Delete a single group entry synchronously (used on local/cross-instance invalidation).
     *
     * @param {string} groupId - Group UUID
     */
    delete(groupId) {
      cache.delete(groupId);
    },

    /**
     * Flush all group entries synchronously.
     */
    clear() {
      cache.clear();
    },

    /**
     * Toggles cache bypass mode.
     * When bypassed is true, all get() calls return null, forcing PostgreSQL queries.
     *
     * @param {boolean} bypassed
     */
    setBypassed(bypassed) {
      isBypassed = Boolean(bypassed);
    },

    /**
     * Returns true if cache reads are currently bypassed.
     *
     * @returns {boolean}
     */
    isBypassed() {
      return isBypassed;
    },

    /**
     * Expiration-aware check. Returns true only if the group is cached and unexpired.
     * If present but expired, lazily deletes the entry and returns false.
     *
     * @param {string} groupId - Group UUID
     * @returns {boolean}
     */
    has(groupId) {
      if (isBypassed) return false;

      const entry = cache.get(groupId);
      if (!entry) return false;

      if (Date.now() > entry.expiresAt) {
        cache.delete(groupId);
        return false;
      }

      return true;
    },

    /**
     * Test inspection helper. Returns true if key is present in map but expired.
     *
     * @param {string} groupId
     * @returns {boolean}
     */
    isExpired(groupId) {
      const entry = cache.get(groupId);
      if (!entry) return false;
      return Date.now() > entry.expiresAt;
    },

    /**
     * Current entry count in the cache map.
     *
     * @returns {number}
     */
    get size() {
      return cache.size;
    },
  };
}
