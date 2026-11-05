# TASK-014: Read Receipts and Read State Learning Record

## 1. Task outcome
- **Goal:** Implement the inbound WebSocket `read_messages` command, atomic database read-state and delivery transition via a row-locking CTE, direct success ACK to the requesting socket, independent post-commit receipt notifications (`delivered_messages` and `read_messages`) routed to the original sender via Redis Pub/Sub, and strict transaction rollback / execution ordering guarantees.
- **Final status:** Passed verification (ready for developer review)
- **Related specifications:** `tasks/TASK_014_READ_RECEIPTS.md`, `WEBSOCKET_SPEC.md`, `DATABASE.md`, `ARCHITECTURE.md`, `PROJECT_SPEC.md`, `TEST.md`

---

## 2. Concepts learned

### 1. Delivery and Read State Invariant & Atomic Transition
- **Explanation:** In Relay, direct messages follow an irreversible state progression:
  $$\text{sent} \longrightarrow \text{delivered} \longrightarrow \text{read}$$
  The PostgreSQL `messages` table enforces the CHECK constraint:
  ```sql
  CONSTRAINT chk_read_requires_delivered CHECK (read_at IS NULL OR delivered_at IS NOT NULL)
  ```
  A message cannot be marked read without simultaneously possessing an authoritative `delivered_at` timestamp. When an offline recipient connects and reads messages before reconnect delivery reconciliation runs, the update statement must transition both timestamps in the same atomic operation:
  ```sql
  SET read_at = now(),
      delivered_at = COALESCE(delivered_at, now())
  ```
  This preserves the CHECK constraint regardless of whether the message was already delivered or was previously undelivered (`delivered_at IS NULL`).
- **Where Relay uses it:** In `backend/src/modules/messages/repository.js` (`markMessagesAsRead`).
- **Why this approach was chosen:** Eliminates race conditions between read transitions and reconnect reconciliation, preventing constraint violations and invalid read states.

---

### 2. Row-Locking CTE for Pre-Update Delivery State Capture
- **Explanation:** If a message was already delivered when sent, the sender already received a `delivered_messages` notification. Marking it read should emit only `read_messages`. However, if the message was undelivered until the moment of reading, the sender must receive both `delivered_messages` (for the newly delivered subset) and `read_messages` (for all rows read).
  Capturing whether each individual row was undelivered *before* the update cannot be done with a separate preliminary `SELECT` followed by `UPDATE`, as concurrent delivery reconciliation or socket drops could race between the two statements.
  PostgreSQL solves this atomically with a row-locking Common Table Expression (`WITH ... FOR UPDATE`):
  ```sql
  WITH eligible AS (
    SELECT id, (delivered_at IS NULL) AS was_undelivered
    FROM messages
    WHERE id = ANY($1::uuid[])
      AND sender_id = $2
      AND receiver_id = $3
      AND read_at IS NULL
    FOR UPDATE
  ),
  updated AS (
    UPDATE messages AS m
    SET read_at = now(),
        delivered_at = COALESCE(m.delivered_at, now())
    FROM eligible AS e
    WHERE m.id = e.id
    RETURNING m.id, m.sender_id, e.was_undelivered
  )
  SELECT id, sender_id, was_undelivered FROM updated;
  ```
- **Where Relay uses it:** In `backend/src/modules/messages/repository.js`.
- **Why this approach was chosen:** Row locking (`FOR UPDATE`) in the CTE locks candidate rows and evaluates `(delivered_at IS NULL) AS was_undelivered` at the exact instant prior to the update. The `RETURNING` clause emits the pre-update boolean and the actually modified message IDs, providing an authoritative result set directly from PostgreSQL.

---

### 3. Two-Phase Dual-Notification Flow (Direct ACK vs. Post-Commit Pub/Sub)
- **Explanation:** Relay strictly bifurcates caller acknowledgements from remote recipient notifications:
  1. **Direct Success ACK:** Sent immediately from the originating gateway directly to the caller's WebSocket connection (`ws`). It is **never** routed through Redis Pub/Sub. The payload contains only the message IDs actually updated by the database query:
     ```json
     {
       "type": "ack",
       "requestId": "uuid",
       "payload": {
         "event": "read_messages",
         "status": "ok",
         "messageIds": ["id-actually-updated-by-the-database"]
       }
     }
     ```
  2. **Post-Commit Sender Notifications:** Dispatched via Redis Pub/Sub on channel `relay:pubsub:messages` to reach the original sender across any cluster instance:
     - `delivered_messages`: Emitted only for rows where `was_undelivered === true`.
     - `read_messages`: Emitted for all updated rows.
- **Where Relay uses it:** In `backend/src/ws/gateway.js` (`event.type === 'read_messages'`) and `backend/src/ws/pubsub.js`.
- **Why this approach was chosen:** Reduces Redis traffic by keeping direct ACKs local to the caller's gateway, while routing receipt notifications to wherever the sender's socket is connected.

---

### 4. Independent Post-Commit Redis Publication Resilience
- **Explanation:** Once the PostgreSQL transaction successfully commits, the database state is durable and authoritative. Redis Pub/Sub is transient and has no durable replay or outbox in V1. If publishing `delivered_messages` fails (e.g. Redis network hiccup), the system must:
  1. Log the failure via Pino (`logger.warn`).
  2. **Not** abort or prevent attempting `publishReadMessages`.
  3. **Not** fail or roll back the client's direct ACK.
  Each post-commit notification is wrapped in its own independent `try/catch` block.
- **Where Relay uses it:** In `backend/src/ws/gateway.js`.
- **Why this approach was chosen:** Prevents partial publication failures from cascading into lost read receipt notifications or failing an already-committed database operation.

---

### 5. Transaction Rollback and Zero-Notification Invariant
- **Explanation:** If an error occurs during query execution or prior to `COMMIT`:
  1. The transaction is immediately rolled back via `await client.query('ROLLBACK')`.
  2. `read_at` and `delivered_at` remain completely unchanged in PostgreSQL.
  3. The gateway returns an error frame (`INTERNAL_ERROR`), never a success ACK.
  4. Zero Redis Pub/Sub notifications are published.
- **Where Relay uses it:** In `backend/src/modules/messages/service.js` (`markMessagesRead`) and `backend/src/ws/gateway.js`.
- **Why this approach was chosen:** Guarantees that clients and remote senders never receive spurious acknowledgements or notifications for state changes that were rolled back in the database.

---

### 6. Strict Execution Ordering
- **Explanation:** The required execution sequence is strictly unidirectional:
  $$\text{BEGIN} \longrightarrow \text{UPDATE} \longrightarrow \text{COMMIT} \longrightarrow \text{DIRECT ACK} \longrightarrow \text{POST-COMMIT NOTIFICATIONS}$$
  - No success ACK or publication may occur before `COMMIT` completes.
  - Furthermore, if direct ACK delivery drops (e.g. caller socket abruptly closes right after dispatch), post-commit notifications to the original sender are still delivered.
- **Where Relay uses it:** In `backend/src/modules/messages/service.js` and `backend/src/ws/gateway.js`. Verified deterministically in Check 12 of `backend/scripts/smoke.js`.

---

## 3. Architecture and Request/Event Flow

```mermaid
sequenceDiagram
    autonumber
    participant Recipient as Recipient (Client)
    participant GW as WebSocket Gateway
    participant Svc as Messages Service
    participant PG as PostgreSQL (pool)
    participant Redis as Redis Pub/Sub (CHANNEL_MESSAGES)
    participant Sender as Original Sender (Client)

    Recipient->>GW: {"type":"read_messages","requestId":"...","payload":{"to":"Alice","messageIds":["m1","m2"]}}
    GW->>GW: Validate payload (Zod: UUID, uniqueIds <= 100, sender != self)
    GW->>Svc: markMessagesRead({ currentUserId, senderId, messageIds })
    Svc->>PG: BEGIN
    Svc->>PG: WITH eligible AS (... FOR UPDATE) UPDATE messages ... RETURNING id, was_undelivered
    PG-->>Svc: [{ id: "m1", was_undelivered: true }]
    Svc->>PG: COMMIT
    Svc-->>GW: { updatedIds: ["m1"], newlyDeliveredIds: ["m1"] }
    GW->>Recipient: {"type":"ack","requestId":"...","payload":{"event":"read_messages","status":"ok","messageIds":["m1"]}}
    rect rgb(240, 248, 255)
    note right of GW: Independent Post-Commit Publications
    GW->>Redis: publish(delivered_messages, { recipientUserId: Alice, messageIds: ["m1"] })
    Redis-->>Sender: {"type":"delivered_messages","payload":{"messageIds":["m1"]}}
    GW->>Redis: publish(read_messages, { recipientUserId: Alice, messageIds: ["m1"] })
    Redis-->>Sender: {"type":"read_messages","payload":{"messageIds":["m1"]}}
    end
```

---

## 4. Key Implementation Decisions and Trade-offs

1. **Deduplication in Zod Refine & Domain Logic:**
   - Inbound `messageIds` is validated with Zod:
     ```javascript
     .refine((data) => new Set(data.messageIds).size <= READ_IDS_MAX, {
       message: `Cannot specify more than ${READ_IDS_MAX} unique message IDs`,
       path: ['messageIds'],
     })
     ```
   - Before passing to SQL, `Array.from(new Set(messageIds))` deduplicates the array so the SQL query never evaluates redundant parameters.
2. **PostgreSQL Row-Locking CTE vs. Separate Statements:**
   - Using a single CTE containing `FOR UPDATE` and `UPDATE ... RETURNING` executes inside a single database round-trip while holding row locks between candidate selection and update.
3. **Non-Intrusive Lifecycle Hooks for Rollback and Order Testing:**
   - In `backend/src/modules/messages/service.js`, `markMessagesRead` supports optional `_onStep` and `_onBeforeCommit(client)` hooks. Passing `client` into `_onBeforeCommit` allowed Section 17 Check 10 to execute an in-transaction query confirming `read_at IS NOT NULL` before throwing an error, deterministically verifying `ROLLBACK` executes and leaves PostgreSQL timestamps `NULL`. `_onStep` emits events upon statement completion, and intercepting server-side socket `send` deterministically verifies that `COMMIT` strictly precedes `DIRECT_ACK`, which strictly precedes both `PUBLISH_DELIVERED` and `PUBLISH_READ`.
4. **Independent Post-Commit Notification Try/Catch Blocks:**
   - Separating `publishDeliveredMessages` and `publishReadMessages` ensures that a failure in the delivery notification does not prevent the read receipt from being published.
5. **Clean Layering for Domain Constants:**
   - Batch limits (`READ_IDS_MAX = 100`) reside in domain module `backend/src/modules/messages/constants.js`. Both domain services and transport-level schema validators (`ws/validator.js`) import from domain constants, preventing transport schemas from leaking into domain service logic.

---

## 5. Problems Encountered, Debugging, and Fixes

1. **`signToken` Signature Mismatch:**
   - *Symptom:* `Smoke tests failed with error: User ID must be a non-empty string`.
   - *Root Cause:* `signToken({ sub: user.id })` was called passing an object instead of string `userId`.
   - *Fix:* Changed to `signToken(user.id)`.
2. **Helper Name in Smoke Script (`openWs` vs `connectWs`):**
   - *Symptom:* `Smoke tests failed with error: openWs is not defined`.
   - *Root Cause:* The existing smoke test helper is named `connectWs`.
   - *Fix:* Replaced all Section 17 references with `connectWs`.
3. **Monkey-Patching `pool.connect` Broke Connection Pooling:**
   - *Symptom:* In Check 12, monkey-patching `pool.connect` with an `async function` broke the callback signature expected internally by `pool.query()`, causing pool exhaustion/deadlock.
   - *Fix:* Removed monkey-patching of `pool.connect`. Added an optional `_onStep` hook to `messagesService.markMessagesRead` to observe `BEGIN`, `UPDATE`, and `COMMIT` safely.
4. **Immediate WebSocket Termination Dropping Inbound Frame:**
   - *Symptom:* In Check 12, calling `ws.send(...)` followed by `ws.terminate()` synchronously on the next line destroyed the TCP socket before Node flushed the frame to the wire.
   - *Fix:* Passed a callback to `ws.send(data, () => ws.terminate())`, ensuring termination occurs only after the frame has entered the TCP socket stream.

---

## 6. Phase 1 Verification Results (Section 17 in `scripts/smoke.js`)

| Check | Description | Action / Command | Result |
|---|---|---|---|
| **Check 1** | Bounds Validation | `read_messages` with 101 unique IDs | **Passed** (`VALIDATION_ERROR`) |
| **Check 2** | Deduplication | `read_messages` with 5 duplicate IDs ($\le 100$ unique) | **Passed** (Accepted, ACK `status: ok`) |
| **Check 3** | Self-target Rejection | `read_messages` with `to: ws.userId` | **Passed** (`VALIDATION_ERROR`) |
| **Check 4** | Unauthorized Boundary | Bob reads Alice's message to Charlie | **Passed** (ACK `messageIds: []`, 0 notifications) |
| **Check 5** | Non-existent IDs | Bob reads non-existent UUIDs | **Passed** (ACK `messageIds: []`, 0 notifications) |
| **Check 6** | Primary Transition (Delivered to Read) | Bob reads delivered message from Alice | **Passed** (ACK `[msgId]`, DB updated, Alice receives `read_messages`, 0 `delivered_messages`) |
| **Check 7** | Already-Read Idempotency | Bob reads already-read message | **Passed** (ACK `[]`, 0 notifications) |
| **Check 8** | Undelivered to Delivered Transition | Bob reads offline message (`delivered_at = NULL`) | **Passed** (Both `delivered_at` and `read_at` set, Alice receives `delivered_messages` and `read_messages`) |
| **Check 9** | Cross-Instance Dual Routing | Bob on Inst 2 reads offline message; Alice on Inst 1 | **Passed** (Bob gets ACK, Alice receives both notifications via Redis Pub/Sub) |
| **Check 10** | Strengthened Rollback Test | Injected error after `UPDATE` before `COMMIT` | **Passed** (`ROLLBACK` executed, `read_at` remains NULL, gateway sends error frame, 0 notifications) |
| **Check 11** | Resilient Redis Publication Failure | `publishDeliveredMessages` fails after commit | **Passed** (Bob gets ACK, DB committed, Alice receives `read_messages`, Pino warning logged) |
| **Check 12** | Explicit Execution Ordering | `BEGIN -> UPDATE -> COMMIT -> DIRECT_ACK -> NOTIF` | **Passed** (Ordering verified, post-commit notifications delivered despite direct ACK drop) |
| **Cumulative** | Full Regression Suite | `npm run smoke` | **Passed** (All 17 sections, 100% pass, exit code 0) |

---

## 7. Final Reflection and Next Learning Targets

- **Reflection:** TASK-014 solidifies Relay's read-state semantics by linking persistence, transactional boundaries, and real-time Pub/Sub delivery. The PostgreSQL row-locking CTE elegantly solves the race between concurrent delivery reconciliation and user read events without requiring distributed locking.
- **Next Learning Targets (TASK-015):** Presence lease lifecycle, atomic global presence index in Redis, heartbeat refresh, and disconnect eviction flows.
