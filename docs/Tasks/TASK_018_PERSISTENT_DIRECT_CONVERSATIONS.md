# TASK-018: Persistent Direct Conversations & Latest Message Tracking

**Status:** Completed  
**Task type:** Phase 1 implementation  
**Learning record:** `docs/learning/TASK_018.md`

## Objective

Implement persistent direct conversations in Relay. Currently, direct messages are persisted in PostgreSQL, but there is no dedicated backend direct-conversation listing capability. Users must be able to retrieve all their existing direct conversations across browsers and devices, with each conversation exposing its latest message, canonical participant ordering, and keyset pagination.

## Hard dependencies

- TASK-002: direct-message schema and indexes.
- TASK-003: backend foundation, database access, errors, and OpenAPI bootstrap.
- TASK-005: authenticated-user context.
- TASK-006: shared pagination utilities (`encodeCursor`, `decodeCursor`) and user service interface.
- TASK-007: direct-message history.
- TASK-009: WebSocket direct messaging.

## Requirements and scope

1. **Database Schema & Canonical Ordering:**
   - Create migration `007_create_direct_conversations.sql` introducing table `direct_conversations`.
   - Columns: `id` (uuid PK), `user1_id` (uuid FK users), `user2_id` (uuid FK users), `last_message_id` (uuid FK messages), `last_message_at` (timestamptz), `created_at` (timestamptz), `updated_at` (timestamptz).
   - Enforce canonical user ordering via constraint: `CONSTRAINT chk_direct_conversations_user_order CHECK (user1_id < user2_id)`.
   - Enforce single row per participant pair via constraint: `CONSTRAINT uq_direct_conversations_users UNIQUE (user1_id, user2_id)`.
   - Create composite indexes:
     - `idx_direct_conversations_user1 ON direct_conversations (user1_id, last_message_at DESC, id DESC)`
     - `idx_direct_conversations_user2 ON direct_conversations (user2_id, last_message_at DESC, id DESC)`
2. **Historical Data Backfill:**
   - In migration `007_create_direct_conversations.sql`, populate historical direct conversations from existing `messages` rows using `SELECT DISTINCT ON (LEAST(sender_id, receiver_id), GREATEST(sender_id, receiver_id))` ordered by `created_at DESC, id DESC`.
3. **Atomic Message Insertion & Monotonic Upsert:**
   - Refactor `messagesRepository.createDirectMessageWithIdempotency` to use a dedicated client connection and execute message insertion and conversation upsert within a single atomic PostgreSQL transaction (`BEGIN ... COMMIT`).
   - If message insertion or conversation upsert fails, roll back the transaction immediately.
   - Conversation upsert applies monotonic protection against out-of-order writes:
     ```sql
     ON CONFLICT (user1_id, user2_id) DO UPDATE
     SET
       last_message_id = EXCLUDED.last_message_id,
       last_message_at = EXCLUDED.last_message_at,
       updated_at = now()
     WHERE
       direct_conversations.last_message_at < EXCLUDED.last_message_at
       OR (
         direct_conversations.last_message_at = EXCLUDED.last_message_at
         AND direct_conversations.last_message_id < EXCLUDED.last_message_id
       );
     ```
   - Idempotent duplicate message transmissions (`ON CONFLICT (id) DO NOTHING` on `messages`) commit cleanly without modifying conversation metadata.
4. **Conversation List REST Endpoint:**
   - Implement `GET /api/v1/conversations?limit=50&cursor=<base64url>` in a dedicated module `backend/src/modules/conversations/`.
   - Require authentication via HTTP-only `token` cookie.
   - Return conversations ordered by `last_message_at DESC, id DESC`.
   - Each conversation item projects:
     - `id`: Conversation UUID.
     - `otherParticipant`: `{ id, name }` (dynamically resolved to the other participant).
     - `lastMessage`: `{ id, senderId, content, createdAt }`.
     - `lastMessageAt`, `createdAt`, `updatedAt`.
   - Return keyset pagination metadata: `page: { limit, nextCursor }`.
   - Preserve microsecond precision in keyset cursors using `to_char(c.last_message_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`.
   - Follow existing route conventions for authenticated read endpoints without adding route-level rate limiting middleware.
5. **Pagination Consistency Limitation:**
   - Keyset pagination provides deterministic traversal over an unchanged dataset. When new messages arrive during active pagination, updated conversations move to the top of the ordering key (`last_message_at`). Snapshot-consistent pagination is out of scope.
6. **OpenAPI & Contract Documentation:**
   - Document `GET /api/v1/conversations` in `backend/src/app.js` OpenAPI spec.
   - Update `DATABASE.md`, `PROJECT_SPEC.md`, `ARCHITECTURE.md`, `API_SPEC.md`, `README_TASK_ROADMAP.md`, `FRONTEND_API_CONTRACT.md`, `FRONTEND_INTEGRATION_MAP.md`, and `FRONTEND_RISKS_AND_DEPENDENCIES.md`.

## Acceptance criteria

- [x] Migration `007_create_direct_conversations.sql` runs cleanly via `migrate.js`.
- [x] Constraints `chk_direct_conversations_user_order` and `uq_direct_conversations_users` are active.
- [x] Historical direct messages backfill correctly with the true chronological latest message.
- [x] Sending direct messages atomically creates or updates direct conversation rows within a single transaction.
- [x] Monotonic update condition prevents older or delayed messages from overwriting newer conversation metadata.
- [x] Idempotent duplicate message transmissions do not alter conversation metadata.
- [x] Conflicting message IDs trigger rollback and return 409 conflict.
- [x] `GET /api/v1/conversations` returns 200 with user direct conversations ordered by activity.
- [x] Keyset pagination navigates multiple pages using preserved microsecond timestamps.
- [x] Caller only sees conversations where they are a participant (`user1_id` or `user2_id`).
- [x] Unauthenticated requests receive 401.
- [x] Existing direct messaging history (`GET /api/v1/messages`) remains fully functional.
- [x] OpenAPI specification documents `GET /api/v1/conversations`.
