# TASK-019: Frontend Persistent Conversation Integration Learning Record

## 1. Task Outcome
- **Goal:** Integrate PostgreSQL-persisted direct conversations (`GET /api/v1/conversations`) into the React frontend, replacing `localStorage` as the authoritative source of truth, enforcing monotonic activity ordering with microsecond precision, preventing REST/WebSocket race conditions, and supporting keyset pagination.
- **Status:** Completed, verified, and compiled with zero build errors.
- **Scope Implemented:**
  - Conversations REST service (`frontend/src/api/conversations.js`) wrapping `GET /api/v1/conversations` with keyset cursor and `AbortSignal` cancellation.
  - Active conversation context (`frontend/src/context/DirectChatContext.jsx`) managing PostgreSQL hydration, microsecond timestamp normalization (`normalizeIsoTimestamp`), deterministic message ID tie-breaking, race-condition mitigation against in-flight WebSocket activity, keyset pagination, and ephemeral conversation lifecycles.
  - Message hook integration (`frontend/src/hooks/useDirectMessages.js`) exposing `createdAt` and `messageId` on message ACK.
  - Chat view integration (`frontend/src/pages/ChatPage.jsx`) passing `messageId` and `createdAt` to `updateContactActivity` upon server ACK.
  - Sidebar presentation (`frontend/src/layout/Sidebar.jsx`) integrating pulsing skeleton loaders, retry error states, pagination triggers, and monotonic activity ordering.

---

## 2. Key Architectural Decisions & Concepts Learned

### Concept 1: Microsecond Timestamp Preservation & Dual Ordering Invariant
- **Challenge:** JavaScript `Date.getTime()` truncates fractional seconds to 3 millisecond digits, whereas PostgreSQL `timestamptz` records 6 microsecond digits. Naive numeric comparisons discard microsecond ordering, while raw string comparison fails across varying fractional lengths (e.g. `.123Z` vs `.123456Z`).
- **Implementation:**
  - Standardized fractional precision via `normalizeIsoTimestamp`:
    `2026-11-23T06:55:00.123Z` &rarr; `2026-11-23T06:55:00.123000Z`.
  - Dual ordering invariant established in TASK-018:
    `compareActivity(a, b)`:
    1. Primary: Lexical comparison of normalized microsecond timestamps.
    2. Secondary: Deterministic tie-breaker on `lastMessageId` via explicit lexical comparator `compareUuid(a.lastMessageId, b.lastMessageId)` (<, >), strictly matching PostgreSQL's bytewise UUID ordering without locale sensitivity.
  - Conversation list ordering:
    1. Primary: `compareActivity(b, a)` (descending).
    2. Tie-breaker: `compareUuid(b.id || b.userId, a.id || a.userId)`.

### Concept 2: REST / WebSocket Race Condition Mitigation
- **Challenge:** A user on a slow network triggers an initial or pagination REST fetch at $t_0$. At $t_1$, an inbound WebSocket frame (`receive_message`) arrives. At $t_2$, the REST response resolves with older state from $t_0$. Blindly spreading REST data would overwrite the $t_1$ message.
- **Implementation:**
  - In `mergeConversations`, each incoming REST item is compared against in-memory state:
    `if (isActivityNewer(existing, incoming))`
  - If existing in-memory state is strictly newer, the client preserves the active `lastMessage`, `lastMessageAt`, and `lastMessageId`, while safely updating database metadata (`id`, `name`, `createdAt`).

### Concept 3: Keyset Pagination & Mutable-Key Ordering Limitation
- **Limitation:** In Relay V1, keyset pagination uses `(last_message_at, id)` as the ordering key. Because `last_message_at` is updated whenever a conversation receives a new message, conversations can move between pages during pagination. Snapshot pagination is explicitly deferred.
- **Deduplication:** When merging new pages, `mergeConversations` indexes existing items by `userId` in a `Map`, guaranteeing no duplicate items exist in state regardless of concurrent shifts.

### Concept 4: Ephemeral vs. Persisted Conversation Lifecycle
- **Challenge:** Discovering a user via `UserSearchModal` creates an active thread before any messages are sent. PostgreSQL only persists direct conversations upon message insertion. Empty threads must not pollute the database or resurrect as phantom empty chats on reload.
- **Implementation:**
  - Ephemeral threads are marked `isTemporary: true`, `lastMessage: null`, `lastMessageAt: null`.
  - Upon first message ACK (`ack: accepted`), `updateContactActivity` sets `isTemporary: false` and populates the message details.
  - If the user leaves or reloads without sending a message, the ephemeral thread naturally clears because it was never in PostgreSQL.

### Concept 5: User-Scoped Session Protection & Cancellation
- **Challenge:** Logging out or switching accounts while an API request is in flight must not leak previous user data into the new session.
- **Implementation:**
  - Instantiated an `AbortController` per user session.
  - On user change or unmount, `controller.abort()` cancels pending Axios requests.
  - `activeUserIdRef` checks `requestUserId === activeUserIdRef.current` before applying state.
  - Full state wipe on logout (`setDirectChats([])`, `setNextCursor(null)`).

---

## 3. Verification & Compliance Summary

- **Build Check:** Ran `npm run build` (Vite v6.4.6) &rarr; Exit Code 0 (0 errors, 1681 modules transformed, built in 4.03s).
- **Whitespace Check:** Ran `git diff --check` &rarr; Clean (0 whitespace/syntax issues).
- **Invariants Verified:**
  - `(normalizeIsoTimestamp, lastMessageId)` comparison correctly identifies newer activity.
  - `mergeConversations` protects newer in-memory activity from stale REST payloads.
  - `Map<userId, Conversation>` deduplicates identical user entries across pages.
  - Ephemeral threads transition to persisted upon message activity.
  - Microsecond timestamps are preserved verbatim without millisecond truncation.
