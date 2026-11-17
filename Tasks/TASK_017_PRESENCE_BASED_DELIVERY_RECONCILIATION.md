# TASK-017: Presence-Based Direct Message Delivery Reconciliation

**Status:** Ready for Review (Specification Draft)  
**Priority:** High  
**Type:** Backend / WebSocket / Realtime Delivery Reconciliation  
**Architecture:** Modular Monolith  
**Implementation:** Node.js, JavaScript (ES Modules), PostgreSQL (`pg`), Redis (`ioredis`), WebSocket (`ws`)  

---

# 1. Objective

Implement presence-based message delivery transitions and reconnect reconciliation for Relay V1.

TASK-009 implemented direct message sending, idempotency, and sender acknowledgements, but deferred presence-aware delivery status. TASK-015 and TASK-016 established Redis connection leases, presence heartbeats, online/offline transition broadcasts, and online snapshots.

TASK-017 completes the delivery lifecycle defined in `PROJECT_SPEC.md` §5.2 and `WEBSOCKET_SPEC.md` §6.1 & §8 by:

1. **Send-Time Delivery Transition:** Evaluating recipient presence in Redis when a direct message is sent; if the recipient has at least one valid presence lease, conditionally transitioning `delivered_at` from `NULL` to `now()` in PostgreSQL and notifying the sender via Redis Pub/Sub (`delivered_messages`).
2. **Reconnect Delivery Reconciliation:** Upon authenticated WebSocket connection (following presence lease creation and snapshot delivery), discovering and updating all pending direct messages (`delivered_at IS NULL`) for the reconnecting recipient in bounded batches using PostgreSQL transaction-scoped advisory locks.
3. **Cross-Instance Reconciliation Serialization:** Serializing reconnect reconciliation for the same recipient across gateway instances using transaction-scoped advisory locks to ensure exhaustive processing without row starvation or stranded pending messages.
4. **Local Gateway Coalescing:** Coalescing concurrent connection reconciliation requests for the same user within a single gateway process using an in-memory promise map.
5. **Sender Notification Fanout:** Grouping transitioned message IDs by sender and publishing `delivered_messages` events through Redis Pub/Sub (`relay:pubsub:messages`) to each respective sender.
6. **No Message-Body Replay:** Preserving the V1 architectural guarantee that WebSocket reconnect does **not** replay message bodies; offline message recovery is strictly through the HTTP history endpoint (`GET /api/v1/messages`).

---

# 2. Context and Dependencies

## 2.1 Preceding Tasks
- **TASK-002 (Database Schema & Migrations):** Created `messages` table with `delivered_at timestamptz NULL`, check constraint `chk_messages_read_delivered`, and the partial index `idx_messages_receiver_undelivered ON messages (receiver_id, created_at) WHERE delivered_at IS NULL`.
- **TASK-007 (Direct Message History):** Implemented keyset pagination for `GET /api/v1/messages`, which already exposes `deliveredAt` in the public DTO.
- **TASK-009 (WebSocket Direct Messaging):** Established `send_message` validation, persistence, idempotency, sender ACKs, and explicitly deferred presence delivery transitions to TASK-017.
- **TASK-010 (Redis Pub/Sub Integration):** Established `relay:pubsub:messages` and standardized versioned envelopes.
- **TASK-014 (Read Receipts):** Implemented `read_messages` with CTE atomic row-locking `COALESCE(delivered_at, now())` and the `pubsub.publishDeliveredMessages` helper.
- **TASK-015 (Redis Presence Leases & Lifecycle):** Implemented expiring connection leases in Redis, companion keys, and `presenceService.isUserOnline(userId)`.
- **TASK-016 (Presence Sweeper, Snapshots & Events):** Implemented background sweeps, initial `online_users` snapshot delivery, and cluster-wide `presence.online` / `presence.offline` events.

## 2.2 Canonical Specification References
- `PROJECT_SPEC.md` §5.2: Delivery lifecycle, send-time delivery, reconnect reconciliation, and absence of message replay.
- `WEBSOCKET_SPEC.md` §6.1: `send_message` presence rules, delivery race settlement, and sender ACK semantics.
- `WEBSOCKET_SPEC.md` §7.5: `delivered_messages` payload contract.
- `WEBSOCKET_SPEC.md` §8: Reconnect and delivery reconciliation steps.
- `DATABASE.md` §3.2: Partial index `idx_messages_receiver_undelivered`.
- `API_SPEC.md` §4.3: Direct message history response schema confirming `deliveredAt` exposure.

---

# 3. Scope and Non-Goals

## 3.1 Included Scope
- **Send-Time Delivery Transition:**
  - Presence check via `presenceService.isUserOnline(to)` after successful direct message persistence.
  - Conditional SQL update: `UPDATE messages SET delivered_at = now() WHERE id = $1 AND delivered_at IS NULL RETURNING id, sender_id`.
  - Publishing `delivered_messages` to the sender over Redis Pub/Sub only if the SQL update returned a transitioned row.
  - Retaining `delivered_at = NULL` and suppressing delivery notification if the recipient is offline.
- **Reconnect Delivery Reconciliation:**
  - Invocation immediately following presence lease creation and snapshot delivery in `backend/src/ws/gateway.js`.
  - Transaction-scoped advisory locking via `SELECT pg_advisory_xact_lock($1::bigint)` to serialize reconciliation per recipient.
  - Bounded batch query: selecting and updating up to 500 rows per transaction using `FOR UPDATE` (strictly without `SKIP LOCKED`).
  - Exhaustive processing loop continuing while a batch returns exactly 500 rows, terminating when fewer than 500 rows are returned.
  - Event-loop yielding between batches via `setImmediate()`.
  - Grouping transitioned message IDs by `sender_id` per committed batch.
  - Publishing `delivered_messages` to each sender over `relay:pubsub:messages`.
- **Local Process In-Flight Coalescing:**
  - An in-memory Map (`activeReconciliations = new Map<userId, Promise<void>>()`) in the WebSocket gateway to prevent duplicate local reconciliation runs across multiple connections of the same user.
- **Failure Resilience:**
  - PostgreSQL committed state remains authoritative; no rollback of `delivered_at` if Pub/Sub fails after commit.
  - Warning logging for post-commit Pub/Sub failures.
- **Phase 1 Verification:**
  - Focused smoke verification in Section 20 of `backend/scripts/smoke.js`.

## 3.2 Non-Goals and Explicit Exclusions
- **No Transactional Outbox:** V1 does not introduce an outbox table or polling worker.
- **No Retry Queues:** Failed Redis publications are not queued in background dead-letter systems.
- **No Message-Body Replay:** Reconnecting WebSockets do not receive missed message bodies; HTTP history endpoint is the sole recovery mechanism.
- **No Group Delivery Receipts:** Group messages in V1 do not track delivery or read timestamps.
- **No Schema Changes:** The existing database schema and partial index `idx_messages_receiver_undelivered` are sufficient.
- **No Comprehensive QA in Phase 1:** Comprehensive testing (integration suites, load testing, chaos injection) belongs to the subsequent Backend Testing & QA milestone.

---

# 4. Existing Architecture and Relevant Components

```
┌─────────────────────────────────────────────────────────────────────────────────┐
│ WebSocket Gateway (backend/src/ws/gateway.js)                                   │
│  - send_message: persists message -> checks presence -> conditional deliver    │
│  - connection: creates lease -> sends snapshot -> triggers reconciliation       │
│  - maintains activeReconciliations Map<userId, Promise> for local coalescing    │
└───────────────────────┬─────────────────────────────────┬───────────────────────┘
                        │                                 │
           uses service │                    uses service │
                        ▼                                 ▼
┌───────────────────────────────────────┐ ┌───────────────────────────────────────┐
│ PresenceService                       │ │ MessagesService                       │
│ (backend/src/modules/presence/        │ │ (backend/src/modules/messages/        │
│  service.js)                          │ │  service.js)                          │
│  - isUserOnline(userId)               │ │  - sendDirectMessage()                │
│    checks unexpired leases in Redis   │ │  - markDeliveredAtSend()              │
│                                       │ │  - reconcilePendingDeliveries()       │
└───────────────────────────────────────┘ └───────────────────┬───────────────────┘
                                                              │
                                              uses repository │
                                                              ▼
                                          ┌───────────────────────────────────────┐
                                          │ MessagesRepository                    │
                                          │ (backend/src/modules/messages/        │
                                          │  repository.js)                       │
                                          │  - markDirectMessageDeliveredAtSend   │
                                          │  - markPendingDeliveredForReceiver    │
                                          │    (with pg_advisory_xact_lock)       │
                                          └───────────────────┬───────────────────┘
                                                              │
                                                  executes on │
                                                              ▼
                                          ┌───────────────────────────────────────┐
                                          │ PostgreSQL Database (messages table)  │
                                          │  - idx_messages_receiver_undelivered  │
                                          │  - delivered_at timestamptz           │
                                          └───────────────────────────────────────┘
```

### Component Boundaries and Invariants
1. **`messagesRepository` ([backend/src/modules/messages/repository.js](file:///c:/Users/HP/Downloads/Message%20app/backend/src/modules/messages/repository.js)):**
   - Owns raw SQL execution, parameter binding, advisory lock statements, and row mapping.
   - Does not publish Redis Pub/Sub events or create HTTP/WebSocket responses.
2. **`messagesService` ([backend/src/modules/messages/service.js](file:///c:/Users/HP/Downloads/Message%20app/backend/src/modules/messages/service.js)):**
   - Owns domain business rules, transaction orchestration, batch looping, and sender grouping.
   - Returns grouped delivery data (`Map<senderId, string[]>`) to the transport caller.
3. **`presenceService` ([backend/src/modules/presence/service.js](file:///c:/Users/HP/Downloads/Message%20app/backend/src/modules/presence/service.js)):**
   - Provides authoritative online check: `isUserOnline(userId)` queries Redis sorted set for unexpired leases (`score > nowMs`).
4. **`PubSubManager` ([backend/src/ws/pubsub.js](file:///c:/Users/HP/Downloads/Message%20app/backend/src/ws/pubsub.js)):**
   - Provides `publishDeliveredMessages({ recipientUserId, messageIds })` on channel `relay:pubsub:messages`.
5. **`WebSocketGateway` ([backend/src/ws/gateway.js](file:///c:/Users/HP/Downloads/Message%20app/backend/src/ws/gateway.js)):**
   - Coordinates transport requests, ACK responses, local promise coalescing, and calls `PubSubManager` for cross-instance routing.

---

# 5. Database Schema and Index Utilization

Zero schema migrations are required for TASK-017. The existing database structure created in TASK-002 and TASK-006 completely satisfies the delivery lifecycle requirements:

### Schema Objects in `messages` Table
```sql
CREATE TABLE messages (
  id uuid PRIMARY KEY,
  sender_id uuid NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  receiver_id uuid NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  content varchar(4000) NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  delivered_at timestamptz NULL,
  read_at timestamptz NULL,
  CONSTRAINT chk_messages_sender_not_receiver CHECK (sender_id <> receiver_id),
  CONSTRAINT chk_messages_content_length CHECK (length(trim(content)) BETWEEN 1 AND 4000),
  CONSTRAINT chk_messages_read_delivered CHECK (read_at IS NULL OR delivered_at IS NOT NULL)
);
```

### Partial Index Utilization
```sql
CREATE INDEX idx_messages_receiver_undelivered
ON messages (receiver_id, created_at)
WHERE delivered_at IS NULL;
```
- Reconnect reconciliation queries filter strictly by `WHERE receiver_id = $1 AND delivered_at IS NULL`.
- PostgreSQL utilizes `idx_messages_receiver_undelivered` directly via an Index Scan, avoiding full table scans and keeping execution efficient as message volume scales.

---

# 6. Send-Time Delivery Flow

When Alice sends a direct message to Bob over WebSocket:

```text
Alice                     Gateway                   PostgreSQL               Redis (Presence)        Redis (PubSub)
  │                          │                          │                           │                      │
  │─── send_message ────────>│                          │                           │                      │
  │    (id, to, content)     │── sendDirectMessage() ──>│                           │                      │
  │                          │   (INSERT delivered_at   │                           │                      │
  │                          │    IS NULL)              │                           │                      │
  │                          │<── status: 'inserted' ───│                           │                      │
  │                          │                          │                           │                      │
  │<── ack (accepted) ───────│                          │                           │                      │
  │                          │                                                                             │
  │                          │── [1. Independent Message Publication]                                      │
  │                          │   publishMessageCreated({ recipientUserId: Bob, message }) ────────────────>│
  │                          │                                                                             │
  │                          │── [2. Independent Delivery Transition]                                      │
  │                          │── isUserOnline(Bob) ────────────────────────────────>│                      │
  │                          │<── boolean (true/false) ─────────────────────────────│                      │
  │                          │                                                                             │
  │                          │── IF Bob is online:                                                         │
  │                          │   UPDATE messages SET delivered_at = now()                                  │
  │                          │   WHERE id = $1 AND delivered_at IS NULL                                    │
  │                          │   RETURNING id, sender_id ──>│                                              │
  │                          │<── [ { id, sender_id } ] ────│                                              │
  │                          │                                                                             │
  │                          │── IF row returned:                                                          │
  │                          │   publishDeliveredMessages({ recipientUserId: Alice, messageIds: [id] }) ──>│
```

### Rules and Execution Ordering:
1. **Database Persistence:** Message is persisted in PostgreSQL with `delivered_at = NULL` by default. Persistence must commit before proceeding.
2. **Sender ACK:** Direct sender ACK (`status: 'accepted'`) is transmitted to Alice immediately upon successful database persistence.
3. **Idempotency Guard:** If `sendDirectMessage` detects an idempotent retry (`status: 'idempotent_duplicate'`), the gateway sends the success ACK and immediately returns. It **never** publishes duplicate `message.created` or `delivered_messages` events.
4. **Independent Recipient Notification:** If not a duplicate, the gateway immediately publishes `message.created` to Bob via `pubsub.publishMessageCreated`. This publication is completely independent of presence checks or delivery-state updates.
5. **Independent Presence and Delivery Transition:**
   - In a separate, independent `try / catch` block, the gateway evaluates recipient presence: `await ps.isUserOnline(to)`.
   - **Recipient Online:** If `isUserOnline(to)` returns `true`:
     - Execute conditional SQL update: `UPDATE messages SET delivered_at = now() WHERE id = $1 AND delivered_at IS NULL RETURNING id, sender_id`.
     - If the update returns a row (`rows.length > 0`), publish `delivered_messages` to the sender (`ws.userId`) via `pubsub.publishDeliveredMessages`.
   - **Recipient Offline:** If `isUserOnline(to)` returns `false`:
     - Leave `delivered_at = NULL`.
     - Suppress delivery notification; delivery will be reconciled when the recipient connects.
   - **Presence Lookup Error:** If `isUserOnline(to)` throws an error (e.g., Redis is unavailable):
     - Log a warning with Pino (`logger.warn`).
     - Do not mark the message delivered.
     - Do not crash or terminate the WebSocket handler.
     - Leave `delivered_at = NULL`; delivery will be reconciled upon reconnect once dependencies recover.
6. **Failure Isolation:** A failure in the presence lookup, SQL delivery transition, or `delivered_messages` publication **never prevents or delays** the normal recipient notification (`message.created`).

---

# 7. Reconnect Reconciliation Flow

When Bob connects or reconnects to any WebSocket gateway instance:

```text
Bob                       Gateway                   PostgreSQL (messages)       Redis (PubSub)
 │                          │                               │                         │
 │─── WS Connect ──────────>│                               │                         │
 │    (Handshake & Auth)    │── createLease()               │                         │
 │                          │── broadcast presence.online   │                         │
 │<── online_users frame ───│── deliver online snapshot     │                         │
 │                          │                               │                         │
 │                          │── reconcilePendingDeliveries ─│                         │
 │                          │   (Bob)                       │                         │
 │                          │                               │                         │
 │                          │   [Begin Batch Loop]          │                         │
 │                          │   1. BEGIN                    │                         │
 │                          │   2. pg_advisory_xact_lock() ─│                         │
 │                          │   3. SELECT ... FOR UPDATE ──>│                         │
 │                          │      (LIMIT 500)              │                         │
 │                          │   4. UPDATE ... RETURNING ───>│                         │
 │                          │   5. COMMIT                   │                         │
 │                          │<── returned rows ─────────────│                         │
 │                          │                                                         │
 │                          │   6. Group by sender_id:                                │
 │                          │      Map<senderId, [id1, id2]>                          │
 │                          │   7. FOR EACH sender:                                   │
 │                          │      publishDeliveredMessages ─────────────────────────>│
 │                          │                                                         │
 │                          │   8. IF rows.length === 500:                            │
 │                          │      yield setImmediate()                               │
 │                          │      repeat loop                                        │
 │                          │      ELSE:                                              │
 │                          │      exit loop (complete)                               │
```

### Invariants:
1. **Reconciliation Timing:** Executes after the presence lease is created and after the initial `online_users` snapshot is sent.
2. **Exhaustive Guarantee:** The loop continues as long as a batch returns 500 rows, guaranteeing no pending rows remain stranded.
3. **Yielding:** Yields execution via `setImmediate()` between batches to avoid starving the Node.js event loop during high backlog volumes.
4. **No Message-Body Replay:** Reconnect reconciliation updates timestamps and notifies senders. It **never transmits message bodies** to Bob over the WebSocket. Bob retrieves conversation history over HTTP.

---

# 8. Advisory Lock Architecture and Serialization

### 8.1 Why Transaction-Scoped Advisory Locks?
Using `FOR UPDATE SKIP LOCKED` during reconnect reconciliation creates a critical flaw: if Connection A locks a batch of 500 rows and Connection B skips those locked rows, Connection B observes 0 rows and prematurely terminates. If Connection A crashes, those 500 rows roll back and remain permanently stranded.

PostgreSQL transaction-scoped advisory locks solve this by providing a lightweight distributed mutex per recipient across all gateway instances.

### 8.2 Lock Key Generation
PostgreSQL advisory locks accept a signed 64-bit integer (`bigint`). The key is generated deterministically from the recipient UUID:

```javascript
import crypto from 'node:crypto';

/**
 * Generates a deterministic 64-bit signed integer lock key for a recipient UUID.
 *
 * @param {string} recipientId - Recipient user UUID
 * @returns {string} Stringified 64-bit signed integer for PostgreSQL bigint binding
 */
export function getRecipientLockKey(recipientId) {
  const hash = crypto
    .createHash('sha256')
    .update(`relay:reconcile:${recipientId}`)
    .digest();

  return hash.readBigInt64BE(0).toString();
}
```

### 8.3 Advisory Lock Execution in SQL
Each batch transaction acquires the advisory lock prior to reading rows:

```sql
BEGIN;
SELECT pg_advisory_xact_lock($1::bigint);

WITH eligible AS (
  SELECT id, sender_id
  FROM messages
  WHERE receiver_id = $2
    AND delivered_at IS NULL
  ORDER BY created_at ASC
  LIMIT $3
  FOR UPDATE
),
updated AS (
  UPDATE messages AS m
  SET delivered_at = now()
  FROM eligible AS e
  WHERE m.id = e.id
  RETURNING m.id, m.sender_id
)
SELECT id, sender_id FROM updated;

COMMIT;
```

### 8.4 Lock Lifecycle and Safety
- **Transaction Scope (`xact`):** The lock is tied to the PostgreSQL transaction. It is automatically released upon `COMMIT` or `ROLLBACK`.
- **Automatic Cleanup on Disconnect:** If the Node.js process crashes, the database pool connection drops, or a statement times out, PostgreSQL automatically rolls back the transaction and releases the advisory lock immediately.
- **Never Use Session-Scoped Locks:** Session-scoped locks (`pg_advisory_lock`) risk leaking connections in connection pools. Only transaction-scoped locks (`pg_advisory_xact_lock`) are permitted.
- **Collisions:** A 64-bit integer space ($1.84 \times 10^{19}$) has negligible collision probability. Even if two different user IDs hash to the same key, queries filter strictly by `receiver_id = $2`. Integrity is never compromised; at worst, one user's batch waits briefly for another's to commit.

### 8.5 Local Gateway Coalescing
To avoid consuming multiple database pool connections when a user connects multiple sockets to the same gateway instance:
```javascript
// In backend/src/ws/gateway.js
const activeReconciliations = new Map(); // userId -> Promise<void>

function triggerReconnectReconciliation(userId) {
  if (activeReconciliations.has(userId)) {
    return activeReconciliations.get(userId);
  }

  const promise = (async () => {
    try {
      await messagesService.reconcilePendingDeliveries({ receiverId: userId });
    } finally {
      activeReconciliations.delete(userId);
    }
  })();

  activeReconciliations.set(userId, promise);
  return promise;
}
```

---

# 9. Concurrency Scenarios

### Scenario 1: Concurrent Reconnects (Multi-Instance)
- Bob connects on Instance 1 and Instance 2 simultaneously.
- Instance 1 begins Batch 1 and acquires `pg_advisory_xact_lock(BobKey)`.
- Instance 2 attempts reconciliation for Bob and blocks waiting on `pg_advisory_xact_lock(BobKey)`.
- Instance 1 updates Batch 1 rows, commits, releases lock, and publishes notifications.
- Instance 2 unblocks, acquires lock, queries `WHERE receiver_id = Bob AND delivered_at IS NULL`, updates Batch 2 rows, commits, and publishes.
- Zero duplicate work; all messages reconciled exhaustively.

### Scenario 2: Gateway Crash During Reconciliation Batch
- Instance 1 begins Batch 1, acquires advisory lock, and updates 500 rows.
- Instance 1 crashes before commit.
- PostgreSQL detects connection termination, rolls back the uncommitted transaction, and releases the advisory lock.
- When Bob reconnects to Instance 2, Instance 2 acquires the lock, sees all 500 rows still pending (`delivered_at IS NULL`), and successfully reconciles them.
- Zero messages are stranded.

### Scenario 3: Send-Time vs. Reconnect Race
- Alice sends a message $M_1$ to Bob at the exact moment Bob reconnects.
- Send-time path and reconnect path both execute conditional SQL updates:
  ```sql
  UPDATE messages SET delivered_at = now() WHERE id = $1 AND delivered_at IS NULL RETURNING id, sender_id;
  ```
- Whichever operation commits first sets `delivered_at = now()` and receives 1 row in `RETURNING`.
- The losing operation evaluates `WHERE delivered_at IS NULL`, matches 0 rows, and receives an empty `RETURNING` set.
- Only the winning path publishes `delivered_messages`. Zero duplicate notifications are emitted.

### Scenario 4: Pub/Sub Failure After Database Commit
- Gateway updates and commits `delivered_at = now()` in PostgreSQL.
- Redis Pub/Sub client throws an error during `publishDeliveredMessages`.
- Gateway catches the error, logs a warning (`logger.warn`), and suppresses the error from crashing the socket.
- The PostgreSQL commit is **not** rolled back.
- Senders querying message history over HTTP (`GET /api/v1/messages?userId=...`) receive the updated `deliveredAt` timestamp.

---

# 10. Failure Handling and Recovery

### 10.1 Send-Time Presence Lookup: Negative Outcome vs. Dependency Failure
The gateway explicitly distinguishes between an offline user and a Redis dependency failure:
1. **Recipient Offline (`isUserOnline` returns `false`):**
   - Recipient currently has zero unexpired presence leases in Redis.
   - Gateway leaves `delivered_at = NULL` in PostgreSQL.
   - Gateway suppresses `delivered_messages` emission.
   - Normal `message.created` publication to the recipient proceeds independently over Redis Pub/Sub.
   - Delivery will be transitioned during reconnect reconciliation when the recipient connects.
2. **Redis Outage / Lookup Error (`isUserOnline` throws):**
   - Redis is temporarily unreachable, throws `ECONNREFUSED`, or times out.
   - Gateway catches the error and logs a structured warning using Pino (`logger.warn({ err: err.message, recipientId: to }, 'Failed to check presence at send time')`).
   - Gateway does **not** mark the message delivered based on an unverified or failing presence check (`delivered_at` remains `NULL`).
   - The WebSocket connection and handler do **not** crash.
   - Normal `message.created` publication proceeds independently (or logs independently if the Redis publisher client is also affected).
   - Delivery will be safely transitioned during reconnect reconciliation once Redis and the recipient recover.

### 10.2 Pub/Sub Failure Isolation During Reconnect Reconciliation
Reconnect reconciliation must never leave batches stranded or roll back committed progress due to transient Pub/Sub failures:
1. **Commit Precedes Publication:** Database transactions of up to 500 rows commit permanently before any Pub/Sub publication is attempted.
2. **Per-Sender Failure Isolation:** Within each committed batch, publications are iterated per sender and wrapped in a localized `try / catch` block:
   ```javascript
   for (const [senderId, messageIds] of deliveryGroups.entries()) {
     try {
       await pubsub.publishDeliveredMessages({ recipientUserId: senderId, messageIds });
     } catch (err) {
       logger.warn(
         { err: err.message, senderId, count: messageIds.length },
         'Failed to publish delivered_messages for sender after commit'
       );
     }
   }
   ```
3. **No Rollback of Committed State:** A Pub/Sub publication failure **never** rolls back or un-sets `delivered_at` in PostgreSQL.
4. **No Loop Abort:** A failure publishing to one sender **never** aborts or terminates the reconciliation loop for subsequent senders or subsequent batches. The loop continues exhaustively until all pending messages are transitioned.
5. **No Outbox or Retry Infrastructure:** Consistent with approved V1 architecture, no transactional outbox table, background queue, or retry scheduler is introduced.
6. **HTTP History Recovery:** Senders recover missed delivery notifications via `GET /api/v1/messages?userId=...`, which is verified to expose the authoritative `deliveredAt` timestamp.

| Failure Mode | Behavior | Recovery Mechanism |
|---|---|---|
| **Recipient offline (`isUserOnline === false`)** | `delivered_at` remains `NULL`. Normal `message.created` publication proceeds. | Message is reconciled upon recipient's next reconnect. |
| **Redis lookup throws (`isUserOnline` error)** | Error caught & logged (`logger.warn`); handler does not crash; `delivered_at` remains `NULL`. Normal `message.created` proceeds. | Message is reconciled upon recipient's next reconnect. |
| **PostgreSQL write fails during send-time transition** | Error logged; `delivered_at` remains `NULL`. Message was already committed. | Reconnect reconciliation will process the message later. |
| **Pub/Sub fails during send-time transition** | Error caught & logged; `delivered_at` remains committed. | Sender recovers delivery timestamp via `GET /api/v1/messages`. |
| **Pub/Sub fails for a sender during reconciliation** | Error caught & logged per sender; transaction NOT rolled back; loop continues to next sender/batch. | Senders recover delivery timestamp via `GET /api/v1/messages`. |
| **Gateway crash mid-reconciliation** | Open transaction rolls back; advisory lock auto-released. | Next reconnect runs reconciliation on remaining pending messages. |
| **Client disconnects during reconciliation** | Bounded batch transactions committed so far remain persisted. | Next reconnect continues from remaining undelivered rows. |

---

# 11. WebSocket Notification Behavior

### Client-Facing Event: `delivered_messages`
Published over Redis Pub/Sub on channel `relay:pubsub:messages` and delivered to sender sockets by `PubSubManager`:

```json
{
  "type": "delivered_messages",
  "payload": {
    "messageIds": [
      "c4a6b2d1-5e8f-4a3b-9c2d-1e4f5a6b7c8d",
      "e8f1a2b3-4c5d-6e7f-8a9b-0c1d2e3f4a5b"
    ]
  }
}
```

### Critical Distinctions:
- **Database Delivery-State Transition:** Atomically updating `delivered_at` from `NULL` to `now()` in PostgreSQL.
- **WebSocket Delivery Notification:** Ephemeral frame (`delivered_messages`) sent to the original sender to update UI checkmarks in real-time.
- **Message-Body Delivery/Replay:** Transmitting message content (`receive_message`). **Never performed on reconnect.** Reconnect only performs receipt transitions.

### Exactly-Once Scope Clarification
The "exactly-once" guarantee applies strictly to:
1. **The conditional database state transition:** `WHERE id = $1 AND delivered_at IS NULL RETURNING id, sender_id`. PostgreSQL guarantees that `delivered_at` transitions from `NULL` to a timestamp at most once.
2. **The winning publication attempt:** Only the single operation (send-time or reconnect) that receives the transitioned row from PostgreSQL attempts to publish `delivered_messages`.

It does **not** promise guaranteed exactly-once network delivery of WebSocket frames to the sender's client. As established in `PROJECT_SPEC.md` §5.2 and `WEBSOCKET_SPEC.md` §12, network drops, client disconnections, or transient Redis Pub/Sub glitches may cause an ephemeral frame to be dropped. Clients reconcile authoritative receipt state via the HTTP history API (`GET /api/v1/messages?userId=...`).

---

# 12. Implementation Breakdown

### Step 1: Lock Key Utility & Messages Repository Updates
- File: [backend/src/modules/messages/repository.js](file:///c:/Users/HP/Downloads/Message%20app/backend/src/modules/messages/repository.js)
- Implement `getRecipientLockKey(recipientId)` exporting the 64-bit signed BigInt generator.
- Implement `markDirectMessageDeliveredAtSend({ messageId, client })`:
  - Executes conditional update `WHERE id = $1 AND delivered_at IS NULL RETURNING id, sender_id`.
- Implement `markPendingDirectMessagesDeliveredForReceiver({ receiverId, client, limit = 500 })`:
  - Acquires `SELECT pg_advisory_xact_lock($1::bigint)`.
  - Executes CTE selecting up to `limit` rows `FOR UPDATE` and updating `delivered_at = now()`.
  - Returns array of `{ id, sender_id }`.

### Step 2: Messages Service Delivery & Reconciliation Orchestration
- File: [backend/src/modules/messages/service.js](file:///c:/Users/HP/Downloads/Message%20app/backend/src/modules/messages/service.js)
- Implement `markDeliveredAtSend({ messageId })`:
  - Calls repository; returns `boolean` indicating if the message was transitioned.
- Implement `reconcilePendingDeliveries({ receiverId, onBatchCommitted })`:
  - Loops while `batch.length === 500`:
    - Connects client from pool.
    - Executes `BEGIN` -> `markPendingDirectMessagesDeliveredForReceiver` -> `COMMIT`.
    - Groups returned rows by `sender_id`: `Map<senderId, string[]>`.
    - Invokes `await onBatchCommitted(groupedMap)`.
    - If `batch.length === 500`, yields via `await new Promise((r) => setImmediate(r))`.
    - Releases client in `finally`.
  - Terminates when `batch.length < 500`.

### Step 3: Gateway Send-Time Integration
- File: [backend/src/ws/gateway.js](file:///c:/Users/HP/Downloads/Message%20app/backend/src/ws/gateway.js)
- In `send_message` handler:
  - After `messagesService.sendDirectMessage` succeeds and ACK is sent:
  - If `isDuplicate`: return immediately without duplicate publications.
  - If not an idempotent duplicate:
    1. **Publish Normal Recipient Notification:**
       - Call `pubsub.publishMessageCreated({ recipientUserId: to, message })` first, maintaining existing delivery behavior.
    2. **Independent Presence Check and Delivery Transition:**
       - In an isolated `try / catch` block:
         - Check `await ps.isUserOnline(to)`.
         - If online (`true`):
           - Call `messagesService.markDeliveredAtSend({ messageId: message.id })`.
           - If transitioned, publish `pubsub.publishDeliveredMessages({ recipientUserId: ws.userId, messageIds: [message.id] })`.
         - If offline (`false`):
           - Do not mark delivered; leave for reconnect reconciliation.
       - Catch presence lookup or delivery update errors and log with Pino (`logger.warn`), ensuring socket does not crash and recipient notification is never affected.

### Step 4: Gateway Reconnect Reconciliation Integration
- File: [backend/src/ws/gateway.js](file:///c:/Users/HP/Downloads/Message%20app/backend/src/ws/gateway.js)
- Implement `activeReconciliations = new Map<string, Promise<void>>()`.
- In socket connection initialization enqueue block:
  - Following lease creation and snapshot delivery:
  - Trigger `triggerReconnectReconciliation(ws.userId)`:
    - Calls `messagesService.reconcilePendingDeliveries` with callback publishing notifications per sender.
    - Within the batch callback, iterate senders with per-sender `try / catch`:
      ```javascript
      for (const [senderId, messageIds] of deliveryGroups.entries()) {
        try {
          await pubsub.publishDeliveredMessages({ recipientUserId: senderId, messageIds });
        } catch (err) {
          logger.warn(
            { err: err.message, senderId, count: messageIds.length },
            'Failed to publish delivered_messages for sender'
          );
        }
      }
      ```
    - Ensures that a publication failure for one sender does not abort subsequent senders or subsequent batches.
    - Catches and logs errors without closing socket.

### Step 5: Phase 1 Smoke Verification
- File: [backend/scripts/smoke.js](file:///c:/Users/HP/Downloads/Message%20app/backend/scripts/smoke.js)
- Add Section 20 verifying the 10 targeted delivery reconciliation checks.

---

# 13. Phase 1 Verification Checklist

Focused verification in [backend/scripts/smoke.js](file:///c:/Users/HP/Downloads/Message%20app/backend/scripts/smoke.js) Section 20:

- [ ] **Check 1: Online Send-Time Delivery State**
  - **Method:** Send direct message while recipient has an active presence lease in Redis.
  - **Expected:** Message row in PostgreSQL has `delivered_at IS NOT NULL`.
- [ ] **Check 2: Offline Send Leaves Delivery State Null**
  - **Method:** Send direct message while recipient has zero presence leases in Redis.
  - **Expected:** Message row in PostgreSQL has `delivered_at IS NULL`.
- [ ] **Check 3: Online Send Delivers Notification Frame**
  - **Method:** Observe sender's WebSocket during online send.
  - **Expected:** Sender receives `type: "delivered_messages"` with matching `messageId`.
- [ ] **Check 4: Offline Send Suppresses Notification Frame**
  - **Method:** Observe sender's WebSocket during offline send.
  - **Expected:** Sender receives ACK, but zero `delivered_messages` frames.
- [ ] **Check 5: Reconnect Delivery Reconciliation**
  - **Method:** Connect recipient socket after offline messages were stored.
  - **Expected:** Undelivered messages are transitioned to `delivered_at IS NOT NULL`.
- [ ] **Check 6: Reconnect Notification Fanout Grouped by Sender**
  - **Method:** Ingest pending messages from Sender A and Sender B for Recipient C; connect Recipient C.
  - **Expected:** Sender A receives `delivered_messages` for A's IDs; Sender B receives `delivered_messages` for B's IDs.
- [ ] **Check 7: Reconnect Does Not Replay Message Bodies**
  - **Method:** Monitor reconnecting recipient's WebSocket during connection and reconciliation.
  - **Expected:** Recipient receives `online_users` snapshot, but zero `receive_message` frames.
- [ ] **Check 8: Bounded Batch Processing Loop**
  - **Method:** Seed pending messages across batch boundaries (>500 rows); trigger reconnect reconciliation.
  - **Expected:** All messages are transitioned exhaustively across sequential transactions.
- [ ] **Check 9: Send-Time vs. Reconnect Race Settlement**
  - **Method:** Concurrently trigger send-time transition and reconnect reconciliation for the same message.
  - **Expected:** Exactly one operation transitions the row; exactly one `delivered_messages` frame is published.
- [ ] **Check 10: Post-Commit Pub/Sub Failure Resilience**
  - **Method:** Simulate Redis publication error after transaction commit; fetch HTTP history via `GET /api/v1/messages`.
  - **Expected:** Server logs warning without crashing; HTTP history returns `deliveredAt` populated.

---

# 14. Acceptance Criteria

1. **Send-Time Transition:** A direct message sent to an online recipient (valid lease in Redis) has `delivered_at` set to `now()` and emits `delivered_messages` to the sender. Normal recipient notification (`message.created`) proceeds independently and is never blocked or delayed by presence checks or delivery updates.
2. **Offline Send:** A direct message sent to an offline recipient retains `delivered_at = NULL` and emits zero delivery notifications.
3. **Exhaustive Reconnect Reconciliation:** All pending direct messages (`delivered_at IS NULL`) for a reconnecting user are transitioned to `now()` regardless of backlog size.
4. **Advisory Lock Serialization:** Reconnect reconciliation is serialized per recipient using `pg_advisory_xact_lock` across instances.
5. **Sender Grouping:** Reconciled messages are grouped by `sender_id`, and `delivered_messages` is dispatched to each respective sender.
6. **No Message Replay:** Reconnecting WebSockets receive zero `receive_message` frames for historical messages.
7. **Race Safety & Exactly-Once Scope:** The send-time delivery transition and reconnect reconciliation race idempotently. Exactly-once guarantees apply strictly to the conditional database state transition and winning publication attempt, not guaranteed client receipt.
8. **Pub/Sub Failure Isolation:** A failure to publish `delivered_messages` after transaction commit does not roll back `delivered_at`, does not crash the gateway, and does not terminate subsequent reconciliation batches.
9. **History Exposure:** `GET /api/v1/messages` correctly exposes `deliveredAt` in message DTOs for client reconciliation.
10. **Phase 1 Smoke Baseline:** All existing 22 checks and 75 assertions in Section 19 continue to pass without regression.

---

# 15. Documentation Requirements

Upon completion of TASK-017 implementation and verification:
- Maintain learning record at `docs/learning/TASK_017.md` adhering to `LOOP_WORKFLOW.md`.
- Detail concepts learned: transaction-scoped PostgreSQL advisory locks, race resolution between write-time and read-time state machines, and batch processing safety.
- Record actual Phase 1 smoke test commands, assertion counts, and verified outcomes.

---

# 16. Explicit Completion Criteria

TASK-017 is complete and ready for developer acceptance only when:
1. All 10 acceptance criteria are satisfied in code and verified.
2. Section 20 smoke tests pass cleanly alongside all preceding checks in `backend/scripts/smoke.js`.
3. Working tree diff is strictly limited to TASK-017 files without unrelated refactoring.
4. `docs/learning/TASK_017.md` is complete and verified.
5. Developer conducts explicit review and formally accepts the task.
