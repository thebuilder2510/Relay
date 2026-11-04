# TASK-007: Direct Message History and Cursor Pagination Learning Record

## 1. Task outcome
- **Goal:** Implement the authenticated direct message history endpoint (`GET /api/v1/messages?userId=<uuid>&limit=50&before=<cursor>`) using backward keyset pagination, microsecond timestamp precision, caller participant authorization, bidirectional retrieval, and ascending chronological presentation.
- **Final status:** Passed verification
- **Related specifications:** `API_SPEC.md` (Sections 1, 3.6, 7), `PROJECT_SPEC.md` (Sections 2.2, 14), `DATABASE.md` (Section 3.2), `ARCHITECTURE.md` (Section 4), `TEST.md`.

## 2. Concepts learned

### Concept 1: Backward Keyset Pagination with Ascending Chronological Inversion
- **Explanation in my own words:** When users open a chat or scroll up into message history, they view messages chronologically (oldest at top, newest at bottom), but the data fetch must retrieve the newest batch of messages prior to a given point in time (scrolling upward/backward into history). A forward scan would fetch from the beginning of time. Instead, the database query executes backward (`ORDER BY created_at DESC, id DESC LIMIT $limit + 1`), selecting the most recent items before the cursor. Once the extra lookahead row is inspected for `hasMore` and the oldest row's `(created_at, id)` is captured for `nextBefore`, the selected page is reversed in-memory (`pageRows.reverse()`) so the response array arrives in ascending chronological order (`created_at ASC, id ASC`).
- **Where Relay uses it:** `backend/src/modules/messages/repository.js` (`listDirectMessages`) and `backend/src/modules/messages/service.js` (`getDirectHistory`).
- **Why this approach was chosen:** Satisfies the chat UI requirement where conversation history is displayed oldest-to-newest while pagination queries move backward in time into older history.

### Concept 2: PostgreSQL Microsecond Precision and Deterministic Tie-Breaking
- **Explanation in my own words:** In a high-throughput messaging system, multiple messages can be created within the same microsecond or share identical timestamps. Keyset pagination using only timestamp would cause infinite pagination loops or skipped messages. Combining `(created_at, id) < ($beforeCreatedAt::timestamptz, $beforeId::uuid)` and ordering by `created_at DESC, id DESC` guarantees deterministic row sequencing because UUIDs are unique. Furthermore, PostgreSQL `timestamptz` stores 6 fractional digits of seconds; formatting the cursor timestamp with `to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')` guarantees that exact microsecond precision is preserved without JavaScript `Date` 3-digit millisecond truncation.
- **Where Relay uses it:** `backend/src/modules/messages/repository.js` and `backend/src/core/utils/pagination.js`.
- **Why this approach was chosen:** Eliminates duplicate rows and skipped messages across page boundaries even when timestamps collide.

### Concept 3: Participant Isolation and Bidirectional History Retrieval
- **Explanation in my own words:** Direct messaging in Relay is bidirectional: a conversation between User A and User B consists of all messages where `(sender = A AND receiver = B) OR (sender = B AND receiver = A)`. For security and privacy, a user must only be able to view conversations in which they are an active participant. If User C queries message history with `userId = A`, the SQL query substitutes `user1Id = C` and `user2Id = A`, returning only messages exchanged between C and A, and never leaking messages between A and B.
- **Where Relay uses it:** `backend/src/modules/messages/repository.js` and `backend/src/modules/messages/service.js`.
- **Why this approach was chosen:** Enforces strict multi-tenant privacy at the SQL query level while naturally supporting bidirectional 1-on-1 conversations.

### Concept 4: Client-Generated UUID Primary Keys in `messages`
- **Explanation in my own words:** While the `users` table generates primary keys via database default `gen_random_uuid()`, the `messages` table requires client-generated UUIDs (`id uuid PRIMARY KEY` without a default). This architectural decision allows WebSocket clients in TASK-009 to generate message UUIDs before sending, ensuring end-to-end idempotency and deduplication across connection drops.
- **Where Relay uses it:** `backend/database/migrations/004_create_messages.sql` and `DATABASE.md` Section 3.2.
- **Why this approach was chosen:** Supports client-driven deduplication and offline message queueing over WebSocket transport without relying on server-assigned IDs.

## 3. Architecture and execution flow
- **Entry point:** `GET /api/v1/messages?userId=<uuid>&limit=50&before=<cursor>`
- **Execution Flow:**
  1. `authenticate` middleware verifies JWT cookie and populates `req.user.id`.
  2. `validateQuery(listMessagesSchema)` validates:
     - `userId`: Required valid UUID.
     - `limit`: Coerced integer between 1 and 100 (default 50).
     - `before`: Optional base64url cursor string.
  3. `messagesController.listDirectHistory` extracts query parameters and calls `messagesService.getDirectHistory`.
  4. `messagesService.getDirectHistory`:
     - Checks if `targetUserId === currentUserId`; if so, throws `400 VALIDATION_ERROR` ('Cannot retrieve conversation history with yourself').
     - Calls `usersService.getById(targetUserId)` across the public module boundary. If user does not exist, throws `404 NOT_FOUND` ('User not found').
     - If `beforeCursor` is present, decodes it via `decodeCursor(beforeCursor)`, which validates ISO timestamp format and UUID format.
     - Invokes `messagesRepository.listDirectMessages({ user1Id, user2Id, limit, before })`.
  5. `messagesRepository.listDirectMessages`:
     - Executes parameterized SQL with `WHERE ((sender_id = $1 AND receiver_id = $2) OR (sender_id = $2 AND receiver_id = $1))`
     - If `before` cursor is present, appends `AND (created_at, id) < ($beforeCreatedAt::timestamptz, $beforeId::uuid)`
     - Appends `ORDER BY created_at DESC, id DESC LIMIT $limit + 1`
  6. Service inspects result rows:
     - `hasMore = rows.length > limit`
     - Slices rows to `limit` count: `pageRows = hasMore ? rows.slice(0, limit) : rows`
     - If `hasMore` is true, extracts the oldest item in `pageRows` (`pageRows[pageRows.length - 1]`) and encodes its `cursor_created_at` and `id` into `nextBefore`.
     - Inverts `pageRows` in-place (`pageRows.reverse()`) so messages are ordered chronologically ascending.
     - Formats rows via `formatMessageDto` into public camelCase DTOs (`id`, `senderId`, `receiverId`, `content`, `createdAt`, `deliveredAt`, `readAt`).
  7. Controller responds with HTTP 200 and `{ messages, page: { limit, hasMore, nextBefore } }`.

## 4. Implementation decisions
| Decision | Reason | Alternatives considered | Consequence |
|---|---|---|---|
| Invert page in service (`pageRows.reverse()`) | Presents chat messages in natural ascending order (`created_at ASC`) while querying backward into history. | Client-side array inversion or double subquery in SQL. | Keeps database index usage optimal (`DESC`) while delivering expected UI ordering contract cleanly. |
| Cross-module user existence check via `usersService.getById` | Respects modular monolith boundaries by avoiding direct repository access across modules. | Directly querying `users` table from `messagesRepository` or skipping user existence check. | Preserves clear architectural boundaries and encapsulation between `users` and `messages` modules. |
| Self-chat rejection (`targetUserId === currentUserId`) | Prevents invalid 1-on-1 conversations with oneself per domain rules. | Permitting self-chat or returning empty list. | Fails fast with clear `400 VALIDATION_ERROR`. |
| Oldest row as `nextBefore` cursor | In backward pagination, the upper bound for the next page is the oldest message of the current page. | Using newest row or offset count. | Deterministic, gapless traversal back through message history. |
| Composite keyset predicate `(created_at, id) < (...)` | Backed by composite indexes `idx_messages_sender_receiver_created` and `idx_messages_receiver_sender_created`. | Offset/limit pagination or timestamp-only filtering. | Stable $O(1)$ index seeks without page drift or duplicate message bugs. |

## 5. Debugging journal
- **Symptom 1:** `signToken` threw `Error: User ID must be a non-empty string` in test runner.
  - *Evidence:* In `smoke.js`, `signToken({ id: userA.id, name: userA.name })` was passed an object instead of string UUID `userA.id`.
  - *Root Cause:* Signature of `signToken(userId, customExpiresIn)` expects a string ID.
  - *Fix:* Updated test caller to pass `signToken(userA.id)` directly.
- **Symptom 2:** Database insert failed with `null value in column "id" of relation "messages" violates not-null constraint`.
  - *Evidence:* Message seed statements in `smoke.js` omitted the `id` column.
  - *Root Cause:* Unlike `users(id)`, `messages(id)` has no database default `gen_random_uuid()` because Relay messages use client-generated UUIDs.
  - *Fix:* Explicitly specified `id` in SQL insert using PostgreSQL's `gen_random_uuid()` for test fixtures.
- **Symptom 3:** `ioredis` threw `Stream isn't writeable and enableOfflineQueue options is false`.
  - *Evidence:* Docker container `relay_redis` had exited while machine was idle.
  - *Root Cause:* Both `relay_postgres` and `relay_redis` were in exited status.
  - *Fix:* Started containers via `docker start relay_postgres relay_redis` and verified healthy status before rerunning smoke checks.

## 6. Phase 1 verification evidence
| Check | Command / Action | Expected Result | Actual Result | Status |
|---|---|---|---|---|
| Static Syntax Checks | `node --check` across messages module, app, and smoke runner | Zero syntax errors | All files passed cleanly | Passed |
| Unauthenticated Access | `GET /api/v1/messages?userId=<uuid>` without cookie | Returns HTTP 401 `UNAUTHENTICATED` | Returned HTTP 401 | Passed |
| Missing Target User | `GET /api/v1/messages` without `userId` param | Returns HTTP 400 `VALIDATION_ERROR` | Returned HTTP 400 | Passed |
| Invalid Target User UUID | `GET /api/v1/messages?userId=not-a-uuid` | Returns HTTP 400 `VALIDATION_ERROR` | Returned HTTP 400 | Passed |
| Non-existent Target User | `GET /api/v1/messages?userId=00000000-...` | Returns HTTP 404 `NOT_FOUND` | Returned HTTP 404 | Passed |
| Self-Chat Prevention | `GET /api/v1/messages?userId=<callerId>` | Returns HTTP 400 `VALIDATION_ERROR` | Returned HTTP 400 | Passed |
| Limit Minimum Bound | `GET /api/v1/messages?userId=<target>&limit=0` | Returns HTTP 400 `VALIDATION_ERROR` | Returned HTTP 400 | Passed |
| Limit Maximum Bound | `GET /api/v1/messages?userId=<target>&limit=101` | Returns HTTP 400 `VALIDATION_ERROR` | Returned HTTP 400 | Passed |
| Malformed Cursor | `GET /api/v1/messages?userId=<target>&before=bad-cursor` | Returns HTTP 400 `VALIDATION_ERROR` | Returned HTTP 400 | Passed |
| Empty Conversation History | Query history with target before any messages sent | Returns HTTP 200, `messages: []`, `hasMore: false`, `nextBefore: null` | Returned HTTP 200 with empty list | Passed |
| Bidirectional Full History | Query history between A and B with 5 bidirectional messages | Returns HTTP 200, all 5 messages (A→B and B→A) in ascending chronological order | Returned 5 messages in exact chronological sequence (Msg 1 to 5) | Passed |
| Public Message DTO Shape | Inspect message items in response | Contains `id`, `senderId`, `receiverId`, `content`, `createdAt`, `deliveredAt`, `readAt` | Verified camelCase DTO structure on all messages | Passed |
| Keyset Pagination Page 1 | Request with `limit=2` | Returns newest 2 messages (Msg 4, 5) in ascending order, `hasMore: true`, valid `nextBefore` referencing Msg 4 | Returned Msg 4 & 5; `nextBefore` decodes to Msg 4 with microsecond precision | Passed |
| Keyset Pagination Page 2 | Request with `limit=2&before=<nextBefore>` from Page 1 | Returns preceding 2 messages (Msg 2, 3), `hasMore: true`, valid `nextBefore` referencing Msg 2 | Returned Msg 2 & 3; `nextBefore` decodes to Msg 2 | Passed |
| Keyset Pagination Page 3 | Request with `limit=2&before=<nextBefore>` from Page 2 | Returns oldest message (Msg 1), `hasMore: false`, `nextBefore: null` | Returned Msg 1; terminates pagination cleanly | Passed |
| Timestamp Tie-Breaking | Seed 2 messages with identical microsecond timestamp `11:30:00.777777+00` | Paginate with `limit=1`; returns both messages across sequential pages without repeats or skips | Verified distinct messages returned using UUID tie-breaker | Passed |
| Participant Isolation (C↔A) | User C queries history with User A | Returns only C↔A messages; strictly zero A↔B messages | Returned only Msg 6; zero leak of A↔B conversation | Passed |
| Participant Isolation (C↔B) | User C queries history with User B | Returns HTTP 200 with empty `messages: []` | Returned empty list | Passed |
| Cumulative Smoke Suite | `npm run smoke` | Runs complete 10-section smoke suite with ephemeral server | All 255 assertions passed | Passed |

## 7. Knowledge gaps, questions, and next targets
- **Knowledge gaps:** None.
- **Next learning targets:** TASK-008: Group Management Endpoints (`/api/v1/groups`).

## 8. Final reflection
TASK-007 successfully implemented the direct message history endpoint with robust backward keyset pagination, microsecond precision preservation, and bidirectional participant isolation. The endpoint strictly adheres to our clean architecture layer separation (`routes → controller → service → repository`) and reuses shared pagination cursor utilities. Direct messages are read-only over HTTP, maintaining alignment with the WebSocket message creation design in TASK-009.
