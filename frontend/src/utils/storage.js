/**
 * Defensive localStorage Utility for Relay Local DM Index
 *
 * Requirements:
 * - Canonical key: relay_direct_chats_${userId}
 * - Never silently prune or delete contacts.
 * - Handles corrupt JSON, malformed schemas, and duplicate IDs gracefully.
 * - Falls back to volatile in-memory storage if localStorage is blocked (SecurityError / private mode).
 * - Catches QuotaExceededError gracefully without crashing and preserves changes in memory.
 * - NEVER stores tokens, passwords, or message contents.
 */

// In-memory fallback map if localStorage is unavailable
const memoryFallback = new Map();

// Set of storage keys that have unpersisted changes in memory (e.g. following QuotaExceededError)
const dirtyKeys = new Set();

/**
 * Validates whether an entry conforms to the Direct Chat schema.
 * @param {any} entry
 * @returns {boolean}
 */
function isValidDirectChatEntry(entry) {
  return (
    entry !== null &&
    typeof entry === 'object' &&
    typeof entry.userId === 'string' &&
    entry.userId.trim().length > 0 &&
    typeof entry.name === 'string' &&
    entry.name.trim().length > 0
  );
}

/**
 * Sanitizes and deduplicates an array of direct chat entries.
 * Normalizes IDs before checking deduplication to prevent whitespace variants.
 * @param {Array<any>} rawList
 * @returns {Array<{ userId: string, name: string, addedAt: string }>}
 */
function sanitizeDirectChats(rawList) {
  if (!Array.isArray(rawList)) return [];

  const seenIds = new Set();
  const valid = [];

  for (const item of rawList) {
    if (isValidDirectChatEntry(item)) {
      const trimmedId = item.userId.trim();
      if (!seenIds.has(trimmedId)) {
        seenIds.add(trimmedId);
        valid.push({
          userId: trimmedId,
          name: item.name.trim(),
          addedAt: typeof item.addedAt === 'string' ? item.addedAt : new Date().toISOString(),
          ...(typeof item.lastMessageAt === 'string' ? { lastMessageAt: item.lastMessageAt } : {}),
        });
      }
    }
  }

  return valid;
}

/**
 * Builds the canonical storage key for a user.
 * @param {string} userId
 * @returns {string}
 */
export function getDirectChatStorageKey(userId) {
  return `relay_direct_chats_${userId}`;
}

/**
 * Checks whether a user's local storage key has unpersisted in-memory state.
 * @param {string} userId
 * @returns {boolean}
 */
export function isStorageDirty(userId) {
  if (!userId || typeof userId !== 'string') return false;
  return dirtyKeys.has(getDirectChatStorageKey(userId));
}

/**
 * Retrieves the local direct chats for a specific authenticated user.
 *
 * Invariant: Unpersisted in-memory snapshots take strict precedence over stale
 * persisted data (e.g. after a QuotaExceededError).
 *
 * @param {string} userId - Authenticated user UUID
 * @returns {Array<{ userId: string, name: string, addedAt: string }>}
 */
export function getStoredDirectChats(userId) {
  if (!userId || typeof userId !== 'string') return [];

  const key = getDirectChatStorageKey(userId);

  // If memory state is marked dirty from a failed write, memory takes strict precedence
  if (dirtyKeys.has(key)) {
    return sanitizeDirectChats(memoryFallback.get(key) || []);
  }

  try {
    if (typeof window === 'undefined' || !window.localStorage) {
      return sanitizeDirectChats(memoryFallback.get(key) || []);
    }

    const raw = window.localStorage.getItem(key);
    if (!raw) {
      return sanitizeDirectChats(memoryFallback.get(key) || []);
    }

    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      // Corrupt JSON detected: discard corrupted string and reset key
      console.warn(`[storage] Corrupt JSON in ${key}; resetting to empty array.`);
      try {
        window.localStorage.setItem(key, JSON.stringify([]));
      } catch {
        // Ignore secondary storage error
      }
      return [];
    }

    return sanitizeDirectChats(parsed);
  } catch (err) {
    // SecurityError / localStorage unavailable: read from memory fallback
    console.warn(`[storage] localStorage unavailable; falling back to memory for ${key}.`, err);
    return sanitizeDirectChats(memoryFallback.get(key) || []);
  }
}

/**
 * Saves the local direct chats for a specific authenticated user.
 *
 * Invariant: Never silently prunes or drops contacts. On quota failure,
 * preserves in memory, marks the key dirty, and returns false so caller knows persistence failed.
 * Retries succeed when storage quota is restored, clearing the dirty flag.
 *
 * @param {string} userId - Authenticated user UUID
 * @param {Array<{ userId: string, name: string, addedAt?: string }>} chats
 * @returns {boolean} True if successfully persisted to localStorage, false if held in memory
 */
export function saveStoredDirectChats(userId, chats) {
  if (!userId || typeof userId !== 'string') return false;

  const key = getDirectChatStorageKey(userId);
  const sanitized = sanitizeDirectChats(chats);

  // Always keep in-memory fallback synchronized
  memoryFallback.set(key, sanitized);

  try {
    if (typeof window === 'undefined' || !window.localStorage) {
      dirtyKeys.add(key);
      return false;
    }

    const payload = JSON.stringify(sanitized);
    window.localStorage.setItem(key, payload);
    // Successful persistence: clear dirty status
    dirtyKeys.delete(key);
    return true;
  } catch (err) {
    // QuotaExceededError or SecurityError: retain in memory and flag dirty
    dirtyKeys.add(key);
    console.warn(`[storage] Failed to write ${key} to localStorage; retained in memory.`, err);
    return false;
  }
}
