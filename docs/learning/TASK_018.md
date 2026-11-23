# TASK-018: Persistent Direct Conversations & Latest Message Tracking Learning Record

## 1. Task outcome
- **Goal:** Implement persistent direct conversations in Relay so users can retrieve all their direct conversations across browsers and devices via `GET /api/v1/conversations`. Ensure atomic persistence with message creation, monotonic latest-message updates, canonical participant ordering, and keyset cursor pagination with microsecond precision.
- **Final status:** Passed verification
- **Related specifications:** `API_SPEC.md` (Section 3.16), `PROJECT_SPEC.md` (Sections 2.1, 5.3), `DATABASE.md` (Sections 2, 3.6), `ARCHITECTURE.md` (Section 3), `FRONTEND_API_CONTRACT.md`, `FRONTEND_INTEGRATION_MAP.md`, `FRONTEND_RISKS_AND_DEPENDENCIES.md`.

## 2. Concepts learned

### Concept 1: Canonical Participant Ordering (`user1_id < user2_id`)
- **Explanation in my own words:** In a 1-on-1 direct conversation, messages can be sent in either direction (A &rarr; B or B &rarr; A). If conversations were indexed by `(sender_id, receiver_id)`, two distinct conversation records could be created for the same two participants. By enforcing `user1_id < user2_id` in SQL constraints and application logic (`user1_id = LEAST(A, B)`, `user2_id = GREATEST(A, B)`), we guarantee that exactly one conversation record exists per participant pair.
- **Concurrency & Deadlock Semantics:** Canonical participant ordering guarantees row-level uniqueness and ensures that concurrent messages between the same pair target the exact same row lock during `ON CONFLICT (user1_id, user2_id) DO UPDATE`. However, canonical ordering alone does not eliminate all transaction deadlocks across multiple tables; strict lock acquisition order (first `messages`, then `direct_conversations`) and keeping the transaction boundary minimal are required to prevent circular waits.
- **Where Relay uses it:** `backend/database/migrations/007_create_direct_conversations.sql` and `backend/src/modules/messages/repository.js`.

### Concept 2: Single-Transaction Atomic Message Persistence and Conversation Upsert
- **Explanation in my own words:** Previously, `createDirectMessageWithIdempotency` executed as an isolated statement directly on `pool`. With conversation tracking, a message must never persist if its conversation metadata fails to update. By acquiring a dedicated pool client (`await pool.connect()`) and executing both operations within `BEGIN ... COMMIT`, failure in either step triggers `ROLLBACK`, guaranteeing zero orphan messages or out-of-sync conversation counters.
- **Where Relay uses it:** `backend/src/modules/messages/repository.js`.

### Concept 3: Monotonic Latest-Message Updates Under Concurrent Writes
- **Explanation in my own words:** In real-time networks, concurrent or delayed messages can arrive out of order. If Message 1 (timestamp 10:00:00) is delayed and commits after Message 2 (timestamp 10:00:01), a naive `ON CONFLICT DO UPDATE` would overwrite Message 2 with Message 1 as the `last_message_id`. By placing a conditional `WHERE` clause on the `ON CONFLICT DO UPDATE`:
  ```sql
  WHERE direct_conversations.last_message_at < EXCLUDED.last_message_at
     OR (direct_conversations.last_message_at = EXCLUDED.last_message_at
         AND direct_conversations.last_message_id < EXCLUDED.last_message_id)
  ```
  PostgreSQL evaluates the condition on the existing row lock; the older message is discarded from updating conversation metadata, preserving the newer message as authoritative.
- **Where Relay uses it:** `backend/src/modules/messages/repository.js`.

### Concept 4: Keyset Pagination with Mutable Ordering Key
- **Explanation in my own words:** Keyset pagination on `(last_message_at DESC, id DESC)` provides index-backed traversal. Because `encodeCursor` in `backend/src/core/utils/pagination.js` expects `{ createdAt, id }` with microsecond ISO text, we project `to_char(c.last_message_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_last_message_at` and pass it as `createdAt` into `encodeCursor`. This integrates seamlessly with the existing shared utility without modification.
- **Pagination Limitation:** Because `last_message_at` updates when new messages arrive, conversations move dynamically to the top during active traversal. Keyset pagination ensures deterministic ordering for an unchanged dataset, but does not provide snapshot consistency across concurrent mutations. This is expected behavior for real-time messaging systems.
- **Where Relay uses it:** `backend/src/modules/conversations/repository.js` and `service.js`.

## 3. Architecture and execution flow

### 1. Ingestion Flow: Direct Message Persistence & Conversation Upsert
1. Client sends `send_message` WebSocket frame.
2. `backend/src/ws/gateway.js` validates payload and verifies rate limits.
3. `messagesService.sendDirectMessage` verifies recipient existence via `usersService.getById`.
4. `messagesRepository.createDirectMessageWithIdempotency`:
   - Acquires client: `const client = await pool.connect()`.
   - Starts transaction: `await client.query('BEGIN')`.
   - Inserts into `messages` with `ON CONFLICT (id) DO NOTHING`.
   - If inserted:
     - Calculates canonical ordering: `user1_id = LEAST(senderId, receiverId)`, `user2_id = GREATEST(senderId, receiverId)`.
     - Upserts into `direct_conversations` with monotonic condition.
     - Commits: `await client.query('COMMIT')`.
     - Returns `{ status: 'inserted', message }`.
   - If conflict on message ID:
     - Selects existing message from `messages`.
     - If parameters match: commits transaction without conversation update; returns `{ status: 'idempotent_duplicate', message: existing }`.
     - If parameters mismatch: rolls back; returns `{ status: 'conflict', message: existing }` (throws 409).
   - Finally releases client: `client.release()`.

### 2. Retrieval Flow: `GET /api/v1/conversations`
1. Request arrives at `GET /api/v1/conversations?limit=50&cursor=<base64url>`.
2. `authenticate` middleware verifies JWT cookie and populates `req.user.id`.
3. `validateQuery(listConversationsSchema)` validates query parameters.
4. `conversationsController.listConversations` delegates to `conversationsService.listConversations`.
5. `conversationsService` decodes cursor via `decodeCursor(cursor)` (if provided).
6. `conversationsRepository.listConversations`:
   - Queries `direct_conversations` where `user1_id = $1 OR user2_id = $1`.
   - Joins `users` to resolve `otherParticipant` based on `CASE WHEN user1_id = $1 THEN user2_id ELSE user1_id END`.
   - Joins `messages` on `last_message_id`.
   - Filters `(last_message_at, id) < ($cursorTime, $cursorId)` if cursor present.
   - Orders by `last_message_at DESC, id DESC LIMIT $limit + 1`.
7. Service checks `hasNextPage = rows.length > limit`, extracts `nextCursor` from the last item, formats rows with `formatConversationDto`.
8. Controller responds with `200 OK` and `{ conversations: [...], page: { limit, nextCursor } }`.

## 4. Implementation decisions

| Decision | Reason | Alternatives considered | Consequence |
|---|---|---|---|
| Single transaction for message insert & conversation upsert | Guarantees atomic consistency. Prevents messages existing without conversation tracking. | Two separate transactions or post-insert background queue. | Ensures strict consistency without eventual consistency bugs or orphan message states. |
| Monotonic check in `ON CONFLICT DO UPDATE` | Protects conversation latest-message metadata against out-of-order writes. | Application-level read-modify-write with SELECT FOR UPDATE. | Eliminates extra round-trips and leverages PostgreSQL row-level locks natively. |
| Dynamic `otherParticipant` resolution in SQL/DTO | Keeps canonical `user1_id < user2_id` database ordering transparent to client consumers. | Exposing `user1` and `user2` directly in the API. | Simplifies frontend consumption so clients receive a clean `otherParticipant` object. |
| Reusing `encodeCursor` with `cursor_last_message_at` as `createdAt` | Reuses existing tested pagination utility without adding duplicate code. | Modifying `pagination.js` to accept dynamic timestamp property names. | Zero breaking changes to shared core utilities while preserving microsecond precision. |
