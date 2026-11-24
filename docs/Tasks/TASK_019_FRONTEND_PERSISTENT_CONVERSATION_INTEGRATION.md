# TASK-019: Frontend Persistent Conversation Integration

**Status:** Completed  
**Task type:** Frontend Implementation & Verification  
**Learning record:** `docs/learning/TASK_019.md`

## Objective

Integrate the persistent direct conversations capability implemented in TASK-018 (`GET /api/v1/conversations`) into the React frontend so that PostgreSQL becomes the authoritative source of truth for the direct conversation list.

## Hard Dependencies

- TASK-018: Persistent Direct Conversations & Latest Message Tracking (`GET /api/v1/conversations`).
- FE-004: User search and conversation sidebar.
- FE-005: Direct messaging, history, pagination and optimistic messaging.

## Requirements and Scope

1. **Authoritative Backend Hydration:**
   - Replace client-local `localStorage` with `GET /api/v1/conversations` as the primary source of truth for direct conversations in `DirectChatContext.jsx`.
   - Implement `conversationsApi` service wrapper (`frontend/src/api/conversations.js`) encapsulating `GET /api/v1/conversations` with keyset cursor and AbortSignal support.

2. **Microsecond Timestamp Precision & Deterministic Ordering:**
   - Preserve backend ISO timestamp strings with microsecond precision verbatim.
   - Forbid converting timestamps to JavaScript `Date` numbers for ordering comparisons.
   - Normalize timestamps with `normalizeIsoTimestamp` to ensure uniform microsecond lexical comparison.
   - Preserve `lastMessageId` in frontend conversation state.
   - Deterministic tie-breaking: Sort conversations descending using `(normalized lastMessageAt, lastMessageId)` with conversation/user ID fallback via explicit lexical comparator `compareUuid` (`<`, `>`):
     ```javascript
     (normalizeIsoTimestamp(b.lastMessageAt), b.lastMessageId) vs (normalizeIsoTimestamp(a.lastMessageAt), a.lastMessageId)
     ```

3. **REST / WebSocket Race Condition Mitigation:**
   - Ensure an older REST response resolving while a WebSocket frame or message send-ACK is in flight cannot overwrite newer in-memory conversation activity.
   - Monotonic update guard: When merging REST items, check `isActivityNewer(existing, incoming)`. If existing in-memory state is strictly newer, preserve the active `lastMessage`, `lastMessageAt`, and `lastMessageId`.

4. **Keyset Pagination & Deduplication:**
   - Support forward keyset cursor pagination (`nextCursor`, `hasMore`, `isLoadingMore`, `loadMoreConversations`).
   - Deduplicate incoming pages by `userId` using a `Map<userId, Conversation>`.
   - Preserve newer in-memory activity when merging paginated pages.
   - Explicitly document the known limitation caused by mutable ordering keys (`last_message_at`). Snapshot pagination is out of scope for V1.

5. **Temporary / Ephemeral Conversation Lifecycle:**
   - Clearly distinguish ephemeral conversations created through `UserSearchModal` (`isTemporary: true`, `lastMessage: null`, `lastMessageAt: null`) from persisted backend conversations.
   - Transition to persisted (`isTemporary: false`) upon the first successfully ACKed outbound message or inbound message.
   - Unpersisted temporary conversations are discarded upon page refresh, preventing empty phantom threads.

6. **Direct URL Navigation & Graceful Fallback:**
   - Handle direct navigation or refresh on `/dm/:userId` asynchronously.
   - Display name falls back gracefully to `User (short-id)` in the interim, updating seamlessly to the contact's name when conversation data arrives.

7. **Authentication Lifecycle & Stale Request Protection:**
   - Prevent stale requests from an earlier user from updating the conversation list after logout or account switching.
   - Use `AbortController` cancellation and `activeUserIdRef` session guards.
   - Immediately clear state on logout (`setDirectChats([])`, `setNextCursor(null)`).

8. **Preservation of FE-004 & FE-005 Functionality:**
   - Strictly preserve optimistic messaging, monotonic status progression ('sending' -> 'sent' | 'interrupted' | 'failed'), message retry handling, history pagination, and real-time WebSocket delivery.

## Acceptance Criteria

- [x] Dedicated `conversationsApi.getConversations({ limit, cursor, signal })` created.
- [x] `DirectChatContext.jsx` hydrates from PostgreSQL via `GET /api/v1/conversations`.
- [x] Raw microsecond ISO strings are preserved without `Date.getTime()` precision truncation.
- [x] Activity ordering uses `(normalized lastMessageAt, lastMessageId)` invariant.
- [x] In-flight REST requests do not overwrite newer real-time WebSocket updates.
- [x] Keyset pagination deduplicates by `userId` and maintains cursor state.
- [x] Ephemeral search conversations transition to persisted upon message ACK.
- [x] Direct navigation `/dm/:userId` resolves contact name gracefully.
- [x] User logout or switch immediately aborts pending requests and wipes state.
- [x] Sidebar renders loading skeletons, error retry banner, and pagination controls.
- [x] Frontend builds cleanly with zero errors (`npm run build`).
