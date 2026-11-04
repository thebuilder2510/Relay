# TASK-012: Group Messaging and History Learning Record

## 1. Task outcome
- **Goal:** Implement durable group-message sending over WebSockets and authenticated group-message history over REST, following `WEBSOCKET_SPEC.md`, `API_SPEC.md`, and `DATABASE.md`.
- **Final status:** Passed verification (ready for developer review)
- **Related specifications:** `Tasks/TASK_012_GROUP_MESSAGING_AND_HISTORY.md`, `WEBSOCKET_SPEC.md`, `API_SPEC.md`, `DATABASE.md`, `ARCHITECTURE.md`, `PROJECT_SPEC.md`

---

## 2. Concepts learned

### 1. Content Validation Parity with Direct Messaging (TASK-009)
- **Explanation:** In messaging protocols, message content rules must be uniform across delivery channels. The approved Relay specification establishes that:
  1. Content must not be empty or whitespace-only (`val.trim().length > 0`).
  2. The original content must be preserved verbatim without trimming or normalization before database persistence. Leading and trailing whitespace (e.g. `"  hello world  "`) must be stored and returned exactly as entered.
  3. The 4,000-character bound must be evaluated using Unicode code points (`[...val].length <= 4000`) rather than JavaScript UTF-16 code units (`val.length`). Emojis and surrogate pairs (which occupy 2 UTF-16 code units) count as single characters.
  4. Idempotency checks must compare the exact raw content (`existing.content === content`).
- **Where Relay uses it:** `backend/src/ws/validator.js` (`sendGroupMessagePayloadSchema`), `backend/src/modules/groups/service.js`, and `backend/scripts/smoke.js`.
- **Why this approach was chosen:** It avoids data loss from unintended string trimming, aligns behavior with direct messaging, correctly counts multi-byte Unicode characters, and prevents subtle encoding mismatches in idempotency matching.

### 2. PostgreSQL Microsecond Precision Timestamps via SQL `to_char`
- **Explanation:** When `node-postgres` (`pg`) queries a `timestamptz` column as `created_at AS "createdAt"`, it parses the timestamp into a JavaScript `Date` object, truncating fractional seconds from 6 digits (microseconds) to 3 digits (milliseconds). This loss of precision creates tie-breaking errors in keyset pagination when multiple messages are inserted within the same millisecond.
- **Where Relay uses it:** In all group message queries in `backend/src/modules/groups/repository.js` (`insertGroupMessage`, `getGroupMessageById`, `listGroupMessages`):
  ```sql
  to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "createdAt"
  ```
  The SQL-formatted string is passed directly into Pub/Sub envelopes, WebSocket frames, and REST DTOs without converting through JavaScript `Date` or `toISOString()`.
- **Why this approach was chosen:** It strictly preserves microsecond precision across SQL, transport, and pagination cursors, eliminating truncation artifacts.

### 3. Parent Row Locking (`SELECT ... FOR UPDATE`) on Message Insertion
- **Explanation:** In concurrent group messaging, a race condition exists between a member sending a message and an admin removing that member or deleting the group. If the sender checks membership outside a lock, an admin can remove the sender before the message is inserted, allowing a non-member to persist a message.
- **Where Relay uses it:** In `backend/src/modules/groups/service.js` (`sendGroupMessage`):
  Every message send begins a dedicated transaction client and executes:
  ```sql
  SELECT id, name FROM groups WHERE id = $groupId FOR UPDATE;
  ```
  Sender membership, sender display name, message insertion, and recipient snapshotting are all executed under this lock.
- **Why this approach was chosen:** Because TASK-011 membership mutations and group deletions lock the parent group row using the exact same strategy, all message sends, membership mutations, and group deletions are strictly serialized at the PostgreSQL engine level.

### 4. Commit-Time Recipient Snapshot Semantics
- **Explanation:** In distributed real-time systems, membership state is fluid. The authorization boundary for group message fan-out must be explicitly defined:
  - Users who are active members when the message transaction commits are eligible recipients.
  - Recipient IDs are queried within the locked transaction before commit.
  - If a member is removed after commit but before Pub/Sub delivery, they may receive that already-authorized notification.
  - Users added after commit are not included in the notification.
  - Removed members cannot send new messages or retrieve group history.
- **Where Relay uses it:** In `groupsService.sendGroupMessage` and `groupsRepository.getGroupRecipients`.
- **Why this approach was chosen:** It provides deterministic authorization semantics rooted in database commit boundaries, ensuring no race conditions can leak messages to unauthorized users.

### 5. Authoritative Sender Display Name Lookup inside Transaction
- **Explanation:** Recipient notification frames require the sender's display name (`receive_group_message` payload includes `name`). Relying on unverified socket state or substituting `"Unknown"` on database errors introduces data inconsistency or masks critical failures.
- **Where Relay uses it:** Inside `groupsService.sendGroupMessage`:
  ```sql
  SELECT name FROM users WHERE id = $senderId;
  ```
  If the user record does not exist, the transaction aborts with `404 NOT_FOUND`.
- **Why this approach was chosen:** The sender name is resolved authoritatively from the database as part of the atomic message transaction, eliminating redundant socket lookups and ensuring genuine database failures are never silently suppressed.

### 6. Shared WebSocket Message Rate Limiting
- **Explanation:** The system policy mandates a message send limit of 30 requests per user per 60 seconds. If direct messages and group messages used separate Redis keys, an attacker could alternate between event types to send 60 messages per minute.
- **Where Relay uses it:** In `backend/src/ws/gateway.js`:
  Both `send_message` and `send_group_message` consume the canonical shared Redis key:
  ```
  relay:ratelimit:message_send:user:${ws.userId}
  ```
  with window: 60s, maxRequests: 30, and dimension: `message_send_user`. This key was approved as the canonical shared counter key across all message sending operations.
- **Why this approach was chosen:** Alternating between message types draws from the exact same counter, enforcing the global 30-message-per-minute policy. No divergent `ws_send` counter is used.

### 7. Decoupled Failure Handling: Local ACK vs. Transient Distributed Pub/Sub
- **Explanation:** PostgreSQL persistence is authoritative; Redis Pub/Sub is transient. Once the database transaction commits:
  1. The direct success ACK (`accepted`) is delivered immediately to the originating gateway socket. The ACK is never published over Redis.
  2. Pub/Sub notification to `relay:pubsub:messages` is published post-commit.
  3. If Redis publication fails (e.g. network partition or buffer overflow), the process logs an error via Pino and does not roll back or crash. The sender ACK remains valid, and offline or missed recipients recover messages through REST history.
- **Where Relay uses it:** In `backend/src/ws/gateway.js` and `backend/src/ws/pubsub.js`.
- **Why this approach was chosen:** Separating durable commit and sender confirmation from best-effort pub/sub delivery ensures high availability and prevents transient broker faults from corrupting durable database state.

### 8. Idempotency and Duplicate Suppression
- **Explanation:** When network instability causes a client to retry sending a message, the gateway must handle retries safely:
  - If the same `id`, `senderId`, `groupId`, and exact `content` are resent, the gateway acknowledges the existing message (`status: accepted`) and **does not republish** to Redis Pub/Sub.
  - If a former member attempts a duplicate retry after being removed from the group, the transaction checks active membership first and rejects the request with `403 FORBIDDEN`.
  - If the client reuses an existing message `id` with different content, group, or sender, the transaction rejects it with `409 IDEMPOTENCY_CONFLICT`.
- **Where Relay uses it:** In `groupsService.sendGroupMessage` and `ws/gateway.js`.
- **Why this approach was chosen:** Guarantees exactly-once logical persistence, prevents duplicate notification spam to recipients, and upholds active membership authorization invariants even on retries.

### 9. Backward Keyset Cursor Pagination for Group History
- **Explanation:** Offset-based pagination (`OFFSET N`) suffers from performance degradation ($O(N)$ row scanning) and page drift when new messages arrive. Keyset pagination using `(created_at, id) < ($beforeCreatedAt, $beforeId)` provides $O(1)$ indexed lookups.
- **Where Relay uses it:** In `backend/src/modules/groups/repository.js` (`listGroupMessages`), `service.js` (`getGroupHistory`), and `controller.js`.
  - Queries `limit + 1` rows ordered by `created_at DESC, id DESC`.
  - If `rows.length > limit`, `hasMore` is `true`, and `nextBefore` is encoded from the oldest row on the page.
  - Results are reversed to ascending chronological order.
  - Returned envelope: `{ messages, page: { limit, hasMore, nextBefore } }`.
- **Why this approach was chosen:** Preserves constant-time database performance, prevents pagination drift, and matches the canonical Relay API contract.

### 10. Genuine Cross-Instance Verification
- **Explanation:** In distributed architectures, verifying Pub/Sub on a single process instance does not prove cross-instance fan-out. A single-instance test could succeed simply because local memory structures forwarded the event.
- **Where Relay uses it:** In `backend/scripts/smoke.js` (Section 15, Check 2):
  - A secondary HTTP server and WebSocket gateway (Instance 2 on port 3100) are created with an independent subscriber and `ConnectionManager`.
  - Member A connects to Instance 1; Member B connects to Instance 2.
  - Registry checks confirm Member B is known only to Instance 2.
  - Member A sends a group message on Instance 1; Member B receives `receive_group_message` on Instance 2 via Redis Pub/Sub.
  - Payload integrity is asserted on Member B, and sender exclusion is verified on Member A.
- **Why this approach was chosen:** Proves that multi-node horizontal scaling works as specified in production topologies.

---

## 3. Architecture and execution flow

### WebSocket Inbound `send_group_message` Sequence:
```
[Client (Member A)]             [Gateway Instance 1]                 [PostgreSQL]             [Redis Pub/Sub]       [Gateway Instance 2]      [Client (Member B)]
         │                               │                                 │                         │                       │                        │
         │─── send_group_message ───────>│                                 │                         │                       │                        │
         │    (requestId, id,            │                                 │                         │                       │                        │
         │     groupId, content)         │── check shared rate limit ─────>│ (Redis check)           │                       │                        │
         │                               │   (relay:ratelimit:message_send)│                         │                       │                        │
         │                               │                                 │                         │                       │                        │
         │                               │── BEGIN Transaction ───────────>│                         │                       │                        │
         │                               │── SELECT ... FOR UPDATE ───────>│ (Lock parent group)     │                       │                        │
         │                               │── Check caller membership ─────>│ (Verify active member)  │                       │                        │
         │                               │── SELECT sender name ──────────>│ (From users table)      │                       │                        │
         │                               │── INSERT group_messages ───────>│ (ON CONFLICT DO NOTHING)│                       │                        │
         │                               │── Snapshot recipient IDs ──────>│ (group_members != sender│                       │                        │
         │                               │── COMMIT ──────────────────────>│                         │                       │                        │
         │                               │                                 │                         │                       │                        │
         │<── ACK (accepted, msgId) ─────│                                 │                         │                       │                        │
         │    (direct local delivery)    │                                 │                         │                       │                        │
         │                               │── publish group_message.created ─────────────────────────>│                       │                        │
         │                               │   (recipients: [B], payload)    │                         │── dispatch event ────>│                        │
         │                               │                                 │                         │                       │── receive_group_message>│
```

### REST Keyset Pagination Sequence:
```
[Client]                                         [API Controller]                    [Groups Service]                 [PostgreSQL]
   │                                                    │                                   │                              │
   │─── GET /api/v1/groups/:id/messages?limit=2 ───────>│                                   │                              │
   │                                                    │── getGroupHistory({groupId,...}) ─>│                              │
   │                                                    │                                   │── Check membership ─────────>│
   │                                                    │                                   │── SELECT limit + 1 DESC ────>│
   │                                                    │                                   │   (created_at, id)           │
   │                                                    │                                   │<── Return rows ──────────────│
   │                                                    │                                   │   (hasMore, nextBefore)      │
   │                                                    │                                   │   (reverse to chronological) │
   │                                                    │<── Return page result ────────────│                              │
   │<── 200 OK ─────────────────────────────────────────│                                   │                              │
   │    { messages: [...],                              │                                   │                              │
   │      page: { limit: 2, hasMore, nextBefore } }     │                                   │                              │
```

---

## 4. Implementation decisions and trade-offs

1. **Database-Driven Sender Display Name Lookup:**
   - *Decision:* Query `users.name` directly within the message transaction.
   - *Trade-off:* Adds one indexed primary key lookup per message send. The advantage is absolute data consistency: no stale socket caches, no redundant socket lookups, and fail-closed behavior if user state is invalid.
2. **Pessimistic Row Locking on Parent Group:**
   - *Decision:* Acquire `SELECT id, name FROM groups WHERE id = $groupId FOR UPDATE` before evaluating sender membership and inserting the message.
   - *Trade-off:* Serializes message sends for a single group in the database. In exchange, it eliminates all concurrency race conditions between sending messages, adding/removing members, and group deletions without distributed locking overhead.
3. **Microsecond Precision in Keyset Cursor:**
   - *Decision:* Format `to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')` in SQL and encode it into base64url cursors.
   - *Trade-off:* Requires custom string-based timestamp handling instead of native JavaScript Date parsing. The benefit is microsecond accuracy for tie-breaking and ordering.
4. **Decoupled Pub/Sub Failure:**
   - *Decision:* Acknowledge sender immediately post-commit and isolate Redis Pub/Sub publication in a non-throwing `try/catch`.
   - *Trade-off:* In the event of a Redis network failure, connected recipients miss the real-time push notification. However, the durable message is never lost or rolled back, the sender ACK is preserved, and clients sync missed messages upon reconnect or polling.

5. **Gateway Lifecycle Isolation and Instance-Scoped Dependency Resolution:**
   - *Decision:* Guard `currentPubSub` and `currentUpgradeHandler` updates with `if (isPrimary)`, and resolve Pub/Sub dependencies via `const activePubSub = pubsub || currentPubSub;` in both direct and group message handlers.
   - *Trade-off:* Secondary gateway instances (e.g., used for cross-instance tests or fault-injection) register their own isolated upgrade handlers and injected Pub/Sub instances without overwriting or interfering with the primary gateway's state.

---

## 5. Problems encountered and solutions

1. **Foreign Key Constraint on User Cleanup:**
   - *Symptom:* `update or delete on table "users" violates foreign key constraint "messages_receiver_id_fkey" on table "messages"` during smoke test cleanup.
   - *Root Cause:* Section 15 Check 7 (shared rate limiting) sent direct messages from `user12Rate` to `user12A`. The teardown query attempted to delete users while rows in `messages` still referenced them as `receiver_id`.
   - *Fix:* Added `DELETE FROM messages WHERE sender_id IN (...) OR receiver_id IN (...)` prior to deleting users in Section 15's setup and teardown.
2. **Identifier Collisions in Cumulative Smoke Runner:**
   - *Symptom:* `SyntaxError: Identifier 'msgId4000' has already been declared` and `Identifier 'subscriber2' has already been declared`.
   - *Root Cause:* Cumulative smoke runner runs as a single ES Module scope across 15 sections. Variables declared with `const` in earlier sections collided with newly added Section 15 variables.
   - *Fix:* Scoped Section 15 variables unambiguously (`msgId4000Group`, `unicode4000Group`, `subscriber2_12`, `connectionManager2_12`, `groupPage1Res`, etc.).
3. **Module Global Leak on Secondary Gateway Creation:**
   - *Symptom:* Instantiating a secondary gateway with injected dependencies (`failingPubSub` on port 3100) unconditionally mutated module-level `currentPubSub` and `currentUpgradeHandler`.
   - *Root Cause:* Lines in `backend/src/ws/gateway.js` did not check `isPrimary` before reassigning `currentPubSub` and `currentUpgradeHandler`. In addition, direct messaging referenced `if (currentPubSub)` rather than the instance-scoped `pubsub`.
   - *Fix:* Guarded both module assignments with `if (isPrimary)`. Updated direct messaging to use `const activePubSub = pubsub || currentPubSub;` matching group messaging. Added behavioral regression checks asserting isolated upgrade listeners, direct and group messaging delivery across primary and secondary gateways with spy Pub/Sub delegation, and verified that `closeWebSocketGateway()` cleanly unregisters the upgrade listener. Production code avoids any test-only inspection helpers.

---

## 6. Phase 1 verification results

All 612 assertions across the entire cumulative smoke test suite passed cleanly.

| Check | Target / Description | Actual Outcome | Status |
| :--- | :--- | :--- | :--- |
| **Check 1** | Whitespace-only content rejection (`400 VALIDATION_ERROR`) | Rejected with `VALIDATION_ERROR` | `Passed` |
| **Check 1** | Empty content rejection (`400 VALIDATION_ERROR`) | Rejected with `VALIDATION_ERROR` | `Passed` |
| **Check 1** | Leading/trailing whitespace preservation | Verbatim raw spaces verified in DB and REST history | `Passed` |
| **Check 1** | Unicode 4,000 code-point boundary acceptance | Accepted, ACK received, verified in DB | `Passed` |
| **Check 1** | Unicode 4,001 code-point boundary rejection | Rejected with `VALIDATION_ERROR` | `Passed` |
| **Check 2** | Genuine cross-instance Pub/Sub delivery (Instance 1 → Instance 2) | Member B on Instance 2 received `receive_group_message` | `Passed` |
| **Check 2** | Cross-instance payload integrity (name, groupName, microsecond createdAt) | Complete payload verified | `Passed` |
| **Check 2** | Sender notification exclusion | Member A on Instance 1 did not receive echo notification | `Passed` |
| **Check 3** | Sender ACK isolation on Redis channel | Raw monitor verified no ACK frame published to Pub/Sub | `Passed` |
| **Check 4** | Idempotent duplicate retry | Returns `accepted` ACK with matching `messageId` | `Passed` |
| **Check 4** | Idempotent duplicate Pub/Sub suppression | Raw monitor verified 0 duplicate Pub/Sub publications | `Passed` |
| **Check 4** | Conflicting message ID reuse | Rejected with `409 IDEMPOTENCY_CONFLICT` | `Passed` |
| **Check 5** | Non-member group message send | Rejected with `403 FORBIDDEN` | `Passed` |
| **Check 6** | Former member duplicate retry | Rejected with `403 FORBIDDEN` | `Passed` |
| **Check 7** | Shared WebSocket rate limit (`relay:ratelimit:message_send:user:${userId}`) | 31st request rejected with `RATE_LIMITED` across direct & group | `Passed` |
| **Check 8** | Concurrent send vs member removal | Serialized cleanly by parent row lock without error | `Passed` |
| **Check 8** | Concurrent send vs group deletion | Serialized cleanly, cascade delete handled properly | `Passed` |
| **Sec 11 Ck 7**| Secondary gateway direct send with spy Pub/Sub (`pubsub || currentPubSub`) | Secondary spy invoked, primary not used, recipient receives message | `Passed` |
| **Check 9** | Real WebSocket gateway publication failure handling (injected failing Pub/Sub, accepted ACK, DB commit, gateway remained operational, subsequent message succeeded, 0 duplicates/rollbacks) | Gateway caught error without crash, sender ACK received, row committed, subsequent message succeeded | `Passed` |
| **Check 9** | Gateway lifecycle isolation (isolated upgrade listeners, primary direct & group messaging fully functional during/after secondary gateway) | Injected dependencies isolated to secondary instance, primary direct and group sends succeed with 1 upgrade listener | `Passed` |
| **Check 10**| Non-member history retrieval | Returned concealed `404 NOT_FOUND` | `Passed` |
| **Check 10**| Keyset backward history pagination (Page 1, 2, 3) | Chronological ascending order, microsecond cursors | `Passed` |
| **Check 10**| Canonical REST history response envelope | Returns `{ messages, page: { limit, hasMore, nextBefore } }` | `Passed` |
| **Check 10**| Invalid pagination cursor | Rejected with `400 VALIDATION_ERROR` | `Passed` |
| **Teardown**| Graceful shutdown via `closeWebSocketGateway()` | Closes primary gateway, unregisters HTTP upgrade listener | `Passed` |
| **Cumulative** | Complete smoke test suite (`npm run smoke`) | **612 / 612 assertions passing** | `Passed` |

---

## 7. Unresolved points, limitations, and future improvements

- **Group Typing Events (TASK-013):** Group typing indicators and transient membership caching are explicitly scoped to TASK-013 and were not implemented here.
- **Group Receipts:** V1 explicitly excludes group delivery and read receipts; group messages are transiently notified and durably persisted for history polling.
- **Database Indexing:** Keyset cursor pagination relies on `idx_group_messages_group_created_id` created in TASK-002, which provides indexed scan performance.

---

## 8. Final reflection

TASK-012 completes durable group messaging and keyset history. By locking the parent group aggregate, Relay serializes message sends against group mutations and deletions, eliminating concurrency races. Reusing the shared message rate limiter prevents protocol evasion, while decoupled Pub/Sub failure handling and SQL microsecond timestamp formatting guarantee data durability and ordering accuracy across distributed gateway instances.
