# TASK-016: Presence Sweeper, Online Snapshots, and Pub/Sub Presence Events

**Status:** Implemented and Verified (Awaiting Developer Acceptance)
**Priority:** High
**Type:** Backend / WebSocket / Realtime Infrastructure
**Architecture:** Modular Monolith
**Implementation:** Node.js, JavaScript (ES Modules), Redis (`ioredis`), WebSocket (`ws`), PostgreSQL

---

# 1. Objective

Implement periodic presence cleanup, global online user snapshot dispatch, and cross-instance presence transition broadcasting for Relay V1.

TASK-015 established atomic Redis data structures, Lua scripts (`createLease`, `refreshLease`, `removeLease`, `sweepUser`), and per-connection socket serialization. TASK-016 activates presence for clients and multi-instance clusters by:

1. Running a background sweeper (`PresenceSweeper`) on a fixed 15-second interval to purge expired connection records and emit offline transitions for users whose leases have expired.
2. Delivering an initial `online_users` snapshot to newly connected WebSocket clients upon successful connection and lease creation.
3. Propagating zero-to-one (`presence.online`) and one-to-zero (`presence.offline`) state transitions across cluster instances via the Redis Pub/Sub channel `relay:pubsub:presence`.
4. Broadcasting client-facing `online` and `offline` WebSocket events to all locally connected clients upon receipt of cross-instance presence messages.
5. Providing bounded execution, starvation reduction, and graceful asynchronous shutdown without blocking the Node.js event loop or corrupting state.

---

# 2. Scope

## 2.1 Included

- **Periodic Presence Sweeper:**
  - Timer-driven background service executing every `PRESENCE_SWEEP_INTERVAL_MS = 15000` (15s).
  - In-cycle `processedCandidates` Set guard to prevent duplicate candidate processing caused by concurrent sorted-set mutations and offset drift.
  - Dynamic offset-shift query mechanism to prevent stubborn candidate head-of-line starvation.
  - Per-cycle execution budget capped at `CYCLE_BUDGET_MS = 5000` (5s), evaluated per candidate via `performance.now()`.
  - Batch size capped at `SWEEP_BATCH_SIZE = 100`, with at most `MAX_BATCHES_PER_CYCLE = 10` (1,000 candidates cap).
  - Event-loop yielding between batches via `setImmediate()`.
  - Atomic per-user cleanup delegated to `sweepUser.lua`.
  - Emission of `presence.offline` to Redis Pub/Sub when `sweepUser` returns `SWEPT_OFFLINE`.
  - Asynchronous graceful shutdown contract awaiting in-flight Redis operation settlement.
  - Terminal lifecycle state machine with idempotent `start()` and stored single settlement promise `stop()`.
- **Global Online Snapshots:**
  - Query method `getOnlineSnapshot()` reading unexpired users (`score > nowMs`) from `relay:presence:active_users`.
  - Strict configuration parsing via Zod: `PRESENCE_MAX_SNAPSHOT_USERS` as a positive integer (default 10,000).
  - Explicit truncation handling: if active users exceed the limit, suppress the snapshot and transmit a protocol-compliant `type: "error"` frame with code `INTERNAL_ERROR` and `requestId: null`, keeping the socket connected while alerting operators.
- **Cross-Instance Pub/Sub Channel (`relay:pubsub:presence`):**
  - Dedicated presence channel with standardized versioned JSON envelopes (`version: 1`, `occurredAt`, `payload: { userId }`).
  - Validation of incoming payloads with Zod UUID schemas; dropping invalid schemas safely.
  - Publishing helpers for `presence.online` and `presence.offline`.
  - Subscriber integration broadcasting `formatWsOnline` and `formatWsOffline` frames to all active local connections in `ConnectionManager`.
- **WebSocket Gateway Presence Wiring:**
  - Dispatching `online_users` snapshot (or capacity error) immediately following `createLease`.
  - Dispatching `presence.online` when `createLease` returns `transition === true` (zero-to-one).
  - Dispatching `presence.offline` when `removeLease` returns `transition === true` (one-to-zero).
- **Bootstrap & Lifecycle Integration:**
  - Instantiating and starting `PresenceSweeper` during composition root initialization.
  - Coordinating shutdown ordering: HTTP -> Gateway -> Sweeper -> PubSub -> DB -> Redis.
- **Verification:**
  - Comprehensive Section 19 smoke tests in `backend/scripts/smoke.js` covering 22 targeted checks.

## 2.2 Excluded

- **Direct-Message Reconnect Delivery Reconciliation:** Updating `delivered_at` on reconnect and publishing `delivered_messages` belongs strictly to **TASK-017**.
- **REST API Presence Endpoints:** Relay V1 presence is exclusively real-time WebSocket.
- **Snapshot Pagination Protocols:** `ARCHITECTURE.md` Section 20 explicitly excludes WebSocket snapshot pagination events in V1.
- **Synthetic Cancellation / Promise.race():** Prohibited by TASK-015 invariants.
- **Modification of TASK-015 Lua Scripts:** All four scripts are frozen and committed (`d2829cd`).

---

# 3. Architecture and Module Responsibilities

```
+-----------------------------------------------------------------------------------+
| 1. PresenceService (backend/src/modules/presence/service.js)                      |
|    - Owns presence domain business logic and data operations.                     |
|    - Exposes: createLease, refreshLease, removeLease, sweepUser, isUserOnline,    |
|      getUserConnectionCount, getOnlineSnapshot.                                   |
|    - Invariants: Pure domain service. Zero WebSocket awareness. No timers.        |
|      Does NOT publish or subscribe to Redis Pub/Sub.                              |
+-----------------------------------------------------------------------------------+
                                          |
                                          | uses
                                          v
+-----------------------------------------------------------------------------------+
| 2. PresenceSweeper (backend/src/modules/presence/sweeper.js)                      |
|    - Background scheduler running on PRESENCE_SWEEP_INTERVAL_MS.                  |
|    - Enforces cycle budget (5s via performance.now), dynamic query offset,        |
|      processedCandidates guard, terminal state machine, and setImmediate yields.  |
|    - Invariants: Delegates user cleanup to presenceService.sweepUser(id).         |
|      Delegates event emission to pubsub.publishPresenceOffline(id).               |
+-----------------------------------------------------------------------------------+
                                          |
                                          | uses
                                          v
+-----------------------------------------------------------------------------------+
| 3. PubSubManager (backend/src/ws/pubsub.js)                                       |
|    - Cross-instance communication fabric over 'relay:pubsub:presence'.           |
|    - Publisher: formats shared versioned envelopes and issues redis.publish().    |
|    - Subscriber: validates incoming envelopes with Zod; calls connectionManager.  |
|    - Invariants: Zero knowledge of presence leases or database rows.              |
+-----------------------------------------------------------------------------------+
                                          |
                                          | invokes
                                          v
+-----------------------------------------------------------------------------------+
| 4. ConnectionManager (backend/src/ws/connectionManager.js)                        |
|    - In-memory registry of active local WebSockets on this process instance.     |
|    - Methods: register, unregister, getUserConnections, getAllConnections.       |
|    - Invariants: Pure in-memory process-local socket map. No Redis interaction.   |
+-----------------------------------------------------------------------------------+
                                          ^
                                          | coordinates
+-----------------------------------------------------------------------------------+
| 5. WebSocketGateway (backend/src/ws/gateway.js)                                   |
|    - Transport lifecycle coordinator: HTTP upgrade, auth, framing, heartbeat.     |
|    - Invokes presenceService.createLease() on connection.                         |
|    - Invokes presenceService.getOnlineSnapshot() and sends snapshot / error.    |
|    - Triggers pubsub.publishPresenceOnline() when res.transition === true.        |
|    - Invokes presenceService.removeLease() on close; triggers offline publish.    |
|    - Invariants: Does NOT perform direct Redis queries; does not bypass PubSub.   |
+-----------------------------------------------------------------------------------+
```

---

# 4. Redis and WebSocket Contracts

## 4.1 Redis Pub/Sub Envelopes (`relay:pubsub:presence`)

All presence messages conform to the shared versioned Pub/Sub schema (`pubSubEnvelopeSchema`):

### `presence.online`
```json
{
  "event": "presence.online",
  "version": 1,
  "occurredAt": "2026-11-16T14:00:00.000Z",
  "payload": {
    "userId": "018e3f20-b8d1-7c91-9e2b-10f7b534d284"
  }
}
```

### `presence.offline`
```json
{
  "event": "presence.offline",
  "version": 1,
  "occurredAt": "2026-11-16T14:00:00.000Z",
  "payload": {
    "userId": "018e3f20-b8d1-7c91-9e2b-10f7b534d284"
  }
}
```

## 4.2 Client-Facing WebSocket Frames

Conforming strictly to `WEBSOCKET_SPEC.md` Section 7:

### 1. `online_users` (Snapshot Frame)
```json
{
  "type": "online_users",
  "payload": {
    "users": [
      "018e3f20-b8d1-7c91-9e2b-10f7b534d284",
      "018e3f20-b8d1-7c91-9e2b-10f7b534d285"
    ]
  }
}
```

### 2. `online` (Transition Frame)
```json
{
  "type": "online",
  "payload": {
    "userId": "018e3f20-b8d1-7c91-9e2b-10f7b534d284"
  }
}
```

### 3. `offline` (Transition Frame)
```json
{
  "type": "offline",
  "payload": {
    "userId": "018e3f20-b8d1-7c91-9e2b-10f7b534d284"
  }
}
```

### 4. Snapshot Capacity Overflow Error Frame
```json
{
  "type": "error",
  "requestId": null,
  "payload": {
    "code": "INTERNAL_ERROR",
    "message": "Presence snapshot unavailable: active user count exceeds snapshot capacity"
  }
}
```

## 4.3 Snapshot Configuration Parsing and Validation

In `backend/src/config/env.js`, `PRESENCE_MAX_SNAPSHOT_USERS` is parsed and validated using Zod:
```javascript
PRESENCE_MAX_SNAPSHOT_USERS: z.coerce.number().int().positive().default(10000)
```
- A value <= 0 or non-numeric string fails immediately at startup with a `ZodError` (`Expected positive integer`), failing closed and preventing execution with an invalid capacity setting.

---

# 5. Core Architectural Policies and Operational Semantics

## 5.1 Snapshot Capacity & Truncation Invariant
- `PRESENCE_MAX_SNAPSHOT_USERS` defaults to `10000`.
- The repository queries `limit + 1`.
- If `users.length > limit`:
  1. The server **never sends truncated data disguised as complete**.
  2. The `online_users` frame is suppressed.
  3. The server transmits the `INTERNAL_ERROR` frame above with `requestId: null`.
  4. The WebSocket connection remains **open and healthy**; real-time `online`/`offline` push events continue to be delivered.
  5. An alert-level structured Pino warning is emitted for operations.

## 5.2 Best-Effort Eventual Consistency & Client Idempotency
- **No Distributed Lock:** Generation of the snapshot and delivery of live Pub/Sub events are decoupled.
- **Race Inversion:** If an `offline` event arrives at a connecting socket before the `online_users` snapshot, and the snapshot was read just before the offline mutation committed in Redis, the client will observe a stale online state.
- **Client Set Semantics:** Clients apply `Set.add(userId)` on `online` and `Set.delete(userId)` on `offline`. Duplicate events are harmless no-ops, but inverted events require reconnection to reconcile.
- **No In-Band Self-Healing:** Connected clients do not poll and do not receive unsolicited periodic snapshot pushes. Stale state heals upon client reconnection.

## 5.3 Sweeper Starvation Reduction & Dynamic Offset Accounting
- **Batch Query Contract:**
  Each batch within a sweep cycle queries expired members from the global active users index using:
  ```text
  ZRANGEBYSCORE active_users -inf nowMs LIMIT queryOffset SWEEP_BATCH_SIZE
  ```
  where `SWEEP_BATCH_SIZE = 100`, `nowMs` is obtained from Redis `TIME`, and `queryOffset` starts at `0` for each 15-second cycle.

- **In-Cycle Duplicate Prevention (`processedCandidates` Set):**
  - Redis sorted sets are live data structures subject to concurrent mutations by other gateway instances, client connections (`createLease`), heartbeats (`refreshLease`), and explicit disconnections (`removeLease`).
  - Concurrent mutations cause member positions to shift dynamically relative to `queryOffset` (offset drift). This drift can cause candidates already seen in an earlier batch to appear again in a subsequent batch of the same cycle.
  - To prevent duplicate evaluation of candidates within a single cycle, `PresenceSweeper` maintains an in-cycle `processedCandidates = new Set()`.
  - For each candidate `userId` in a fetched batch:
    - **Step 1 (In-Cycle Guard):**
      ```javascript
      if (processedCandidates.has(userId)) {
        queryOffset++;
        continue;
      }
      ```
      If `processedCandidates.has(userId)` is true, the candidate was already evaluated during this cycle. The guard immediately skips it without executing `sweepUser`, and `queryOffset++` advances past the duplicate entry.
    - **Step 2 (Record Prior to Invocation):**
      ```javascript
      processedCandidates.add(userId);
      ```
      The candidate is added to `processedCandidates` **immediately before** invoking `sweepUser(userId)`. This ensures that even if the operation fails or encounters an ambiguous network outcome, the candidate is recorded and will never be processed more than once within the same cycle.
    - At the completion of the cycle (or upon early exit), `processedCandidates.clear()` is called and `queryOffset` resets to `0`.

- **Dynamic Offset Accounting & Ambiguous Redis Operation Outcome:**
  When an unvisited candidate is evaluated via `presenceService.sweepUser(userId)`, `queryOffset` changes depending on the outcome:
  1. **(a) `SWEPT_OFFLINE` (`res.status === 'SWEPT_OFFLINE'`):**
     `sweepUser.lua` verified no valid connections remained and executed `ZREM active_users userId`. The candidate is removed from the sorted set entirely, purging it from the `[-inf, nowMs]` range. All subsequent candidates in the sorted set immediately shift left by 1 position. Therefore, **`queryOffset` does NOT increment**.
  2. **(b) `RESCHEDULED_VALID` (`res.status === 'RESCHEDULED_VALID'`):**
     `sweepUser.lua` found active unexpired connection leases and executed `ZADD active_users maxValid userId` where `maxValid > nowMs`. Because `maxValid > nowMs`, the candidate's score is in the future, purging it from the `[-inf, nowMs]` query range. All subsequent candidates in the query range shift left by 1 position. Therefore, **`queryOffset` does NOT increment**.
  3. **(c) `PRECONDITION_FAILED` (`res.status === 'PRECONDITION_FAILED'`):**
     `sweepUser.lua` returned `PRECONDITION_FAILED` because either the candidate was missing from `active_users` (`not activeScore`, e.g. swept or deleted concurrently) or its score was already updated to `> nowMs` (`activeScore > nowMs`, e.g. refreshed concurrently). In both cases, the candidate is already absent from the `[-inf, nowMs]` range, and subsequent candidates shift left. Therefore, **`queryOffset` does NOT increment**.
  4. **(d) Ambiguous Exception / Network Failure (Caught in `try...catch`):**
     If `sweepUser` throws an unhandled error (e.g. Redis network timeout, connection reset, or client socket closure), **the outcome is inherently ambiguous**:
     - *Possibility 1 (Redis executed the command):* Redis successfully processed `sweepUser.lua` and mutated `active_users`, but the response was lost on the wire. In this case, the candidate *was* removed or rescheduled, and subsequent elements in `active_users` shifted left by 1.
     - *Possibility 2 (Redis never received/executed the command):* The command was dropped before execution or rejected. In this case, the candidate remains at its position in `[-inf, nowMs]`.

     **Resolution Algorithm:**
     - The sweeper does **NOT** increment `queryOffset` inside the `catch` block.
     - If Possibility 1 occurred (mutation committed): leaving `queryOffset` unchanged correctly aligns with the shifted elements in Redis. The next candidate shifts into `queryOffset` and is evaluated without being skipped.
     - If Possibility 2 occurred (mutation did not commit): the unmutated candidate remains at `queryOffset`. When the next batch is fetched, that candidate is returned again at `queryOffset`. Because the candidate was added to `processedCandidates` in Step 2 before invocation, the guard in Step 1 immediately triggers:
       `processedCandidates.has(userId)` evaluates to `true`, **increments `queryOffset++`**, and skips the candidate without re-executing `sweepUser`.
     - This guarantees:
       1. No unnecessary Redis round-trips or probe commands are introduced.
       2. A candidate is never repeatedly processed within the same cycle.
       3. A successfully removed/rescheduled candidate does not cause the next candidate to be skipped due to an incorrect offset increment.
       4. An unmutated failed candidate does not cause head-of-line blocking in subsequent batches of the cycle.

- **Offset Drift, Revisits & Skips Under Concurrent Mutations:**
  - Concurrent mutations across gateway instances cause live sorted-set elements to shift positions:
    - **Revisits:** An element shifting rightward or re-appearing in a later batch offset is detected and suppressed by the `processedCandidates` set guard, incrementing `queryOffset++` and skipping duplicate execution.
    - **Skips:** An element shifting to an index lower than `queryOffset` before being read will be skipped in the current cycle.
  - **Starvation Classification:** Formally classified as **Best-Effort Starvation Reduction** (NOT deterministic starvation freedom). At the start of each new 15-second cycle, `queryOffset` resets to `0` and `processedCandidates` is cleared, making skipped candidates eligible for evaluation in subsequent cycles (subject to batch caps and cycle budgets).

- **Candidate & Event Isolation:**
  - Each `presenceService.sweepUser(userId)` invocation is wrapped in an individual `try...catch`. An error on candidate K does not crash the sweeper and does not abort the cycle.
  - Each `pubsub.publishPresenceOffline(userId)` invocation is wrapped in an isolated `try...catch`. If publication throws, it does not reverse or misclassify the successful Redis cleanup; the user remains cleanly swept in Redis, the failure is logged via `logger.warn`, and the sweeper advances to the next candidate.

- **Redis Outage Handling:**
  If Redis is down when the sweeper fires, the error is caught at the cycle boundary and logged. The sweeper does not crash and does not use artificial timeouts. The next scheduled 15-second tick retries automatically when Redis recovers.

- **Mid-Batch Budget Enforcement:**
  `performance.now() - cycleStartMonotonic >= CYCLE_BUDGET_MS` is evaluated inside the candidate loop to prevent long individual Redis operations from overshooting the 5-second deadline.

## 5.4 Graceful Sweeper Shutdown and Terminal Lifecycle Semantics
- **Lifecycle State Machine:**
  The `PresenceSweeper` operates as a strict state machine across four lifecycle states:
  ```text
  [INITIAL] ---> [RUNNING] ---> [STOPPING] ---> [TERMINATED]
      |                                              ^
      +----------------------------------------------+
  ```
  - `INITIAL`: Instance instantiated; interval timer not yet started.
  - `RUNNING`: `start()` invoked; periodic timer active (`setInterval`).
  - `STOPPING`: `stop()` invoked; timer cleared, active sweep cycle draining.
  - `TERMINATED`: Terminal state; cycle fully settled, no further processing possible.

- **Terminal Lifecycle Contract & Single Settlement Promise:**
  1. **One-Time Lifecycle Component:** `PresenceSweeper` is an application-lifetime background singleton. Once stopping begins (`STOPPING` or `TERMINATED`), the sweeper cannot be restarted.
  2. **`start()` Semantics:**
     - If state is `INITIAL`: Schedules periodic timer (`setInterval`), transitions to `RUNNING`, returns `true`.
     - If state is `RUNNING`: Idempotent safe no-op, returns `true`.
     - If state is `STOPPING` or `TERMINATED`: **Safely returns `false` without restarting** and logs a warning:
       `logger.warn({ state: this._state }, 'Cannot start PresenceSweeper: sweeper is permanently terminated')`.
  3. **`stop()` Semantics & Stored Settlement Promise:**
     To guarantee settlement promise idempotency across all lifecycle states, `PresenceSweeper` maintains a single stored promise reference: `this._stopPromise = null`.
     - If `this._stopPromise !== null`:
       Immediately returns `this._stopPromise`. Every subsequent invocation of `stop()` (including repeated calls after termination) returns the **exact same stored promise reference** without allocating a new `Promise.resolve()` each time.
     - If `this._stopPromise === null`:
       - **State is `INITIAL`:** Transitions directly to `TERMINATED`. Stores and returns `this._stopPromise = Promise.resolve()`. Permanent terminal state is established.
       - **State is `RUNNING`:** Transitions to `STOPPING`. Clears `setInterval`. Sets `this._isStopping = true`. Assigns `this._stopPromise`:
         ```javascript
         this._stopPromise = (async () => {
           if (this._activeCyclePromise) {
             await this._activeCyclePromise;
           }
           this._state = 'TERMINATED';
         })();
         ```
         Returns `this._stopPromise`.
       - **State is already `TERMINATED`:** Stores and returns `this._stopPromise = Promise.resolve()`.

- **In-Flight Redis Operation Drainage:**
  The candidate loop in the active cycle checks `if (this._isStopping) break;` between candidates. If a Redis command (`sweepUser`) is already in flight when `stop()` is called, the sweeper waits for that operation to settle before completing shutdown. No additional candidates are dispatched once `_isStopping` is set.

- **Unbounded Redis Settlement Limitation:**
  In accordance with TASK-015 invariants, `Promise.race()` is not used. If an in-flight Redis command stalls indefinitely at the socket level, `presenceSweeper.stop()` will remain pending. Process supervisors / container orchestrators (and the 10-second watchdog in `index.js`) provide external termination fallback.

- **Teardown Ordering in `index.js`:**
  1. `await server.close()`
  2. `await gateway.closeGateway()`
  3. `await presenceSweeper.stop()`
  4. `await pubsub.close()`
  5. `await pool.end()`
  6. `await redis.quit()`

## 5.5 Pub/Sub Subscriber Lifecycle and Fault Tolerance
- **Subscriber Connection Lifecycle (`backend/src/ws/pubsub.js`):**
  - Relay uses a dedicated `ioredis` subscriber client.
  - On network disconnection, the subscriber emits `'close'`, `'end'`, or `'reconnecting'`, triggering `onDisconnected`: marks active subscriptions inactive, increments `connectionGeneration`, bypasses caches, and logs a warning via `logger.warn`.
  - When the TCP connection restores, `ioredis` emits `'ready'`, triggering `onReadyHandler`: increments `connectionGeneration` and invokes `restoreSubscriptions(gen)`.
  - `restoreSubscriptions` issues `await subscriber.subscribe(CHANNEL_MESSAGES, CHANNEL_MEMBERSHIP, CHANNEL_PRESENCE)`.
  - Subscriptions are restored automatically upon connection recovery according to the existing `pubsub.js` architecture without introducing ad hoc reconnect mechanisms.
- **Subscriber Error Handling:**
  - Subscriber errors log via `logger.warn` or `logger.error` and do not crash the Node.js process.
  - Incoming payloads are validated against Zod schemas; malformed envelopes or non-UUID payloads are dropped safely with warning logs.
- **Phase 1 Verification Scope & Documented Limitation:**
  - Unit verification isolates `restoreSubscriptions` across all three channels and validates simulated error / ready event handling without requiring network instability.
  - Integration verification executes genuine client socket disconnection (`subscriber.disconnect()`) and reconnection (`subscriber.connect()`) against local Redis, validating end-to-end event recovery on an actual reconnected socket.
  - **Limitation:** Mid-flight TCP packet drop, kernel buffer stalls, or OS firewall drops are deferred to Phase 2 end-to-end testing; Phase 1 verifies client-level socket teardown and reconnection.
- **Snapshot/Event Race Inversion:**
  - Decoupled snapshot generation and event delivery can result in an `offline` event arriving at a client socket before an `online_users` snapshot that still lists that user.
  - Client set operations (`Set.delete` then `Set.add`) leave the user marked online until reconnect.
  - This is recognized and documented as an accepted Best-Effort Eventual Consistency limitation in Relay V1; no new protocol events are invented. Reconnection heals the state.

---

# 6. Step-by-Step Implementation Breakdown

```
Step 1: Configuration & Snapshot Repository Query
  ├── Edit backend/src/config/env.js (PRESENCE_MAX_SNAPSHOT_USERS schema)
  ├── Edit backend/src/modules/presence/constants.js
  ├── Edit backend/src/modules/presence/repository.js (getOnlineSnapshot)
  └── Edit backend/src/modules/presence/service.js (getOnlineSnapshot)

Step 2: Pub/Sub Schemas, Formatters & Channel Integration
  ├── Edit backend/src/ws/validator.js (Zod schemas, formatWsOnline, formatWsOffline, formatWsOnlineUsers)
  └── Edit backend/src/ws/pubsub.js (CHANNEL_PRESENCE, subscribe, publish helpers, broadcast)

Step 3: Background Presence Sweeper Implementation
  └── Create backend/src/modules/presence/sweeper.js (PresenceSweeper class, budget, dynamic offset, processedCandidates, terminal lifecycle)

Step 4: WebSocket Gateway Integration
  ├── Edit backend/src/ws/gateway.js (Connect: createLease -> online publish -> snapshot; Close: removeLease -> offline publish)
  └── Error handling & capacity overflow branch

Step 5: Bootstrap & Teardown Composition Root
  ├── Edit backend/src/bootstrap.js (Instantiate presenceSweeper, export in root)
  └── Edit backend/src/index.js (Start sweeper on boot; await stop before pubsub/redis quit)

Step 6: Phase 1 Verification Suite
  └── Edit backend/scripts/smoke.js (Add Section 19 covering 22 verification checks)
```

---

# 7. Phase 1 Verification Checklist (Section 19 in `smoke.js`)

Section 19 of `backend/scripts/smoke.js` implements 22 targeted verification scenarios, all executed and verified:

- [x] **Check 1: Snapshot - Empty State:** `getOnlineSnapshot()` returns empty array when no users are active. (Verified: 3 assertions)
- [x] **Check 2: Snapshot - Expiry Filtering:** `getOnlineSnapshot()` returns users with valid future scores (`> nowMs`) and strictly excludes expired candidates (`score <= nowMs`). (Verified: 4 assertions)
- [x] **Check 3: Snapshot - Capacity Overflow Handling:** When active users exceed `PRESENCE_MAX_SNAPSHOT_USERS`, `getOnlineSnapshot()` reports `isTruncated: true`, and the gateway emits a structured `INTERNAL_ERROR` frame with `requestId: null` without terminating the socket. (Verified: 2 assertions)
- [x] **Check 4: Snapshot - Missing Index Entry Behavior:** A user with a valid connection lease who is artificially deleted from `active_users` is omitted from the snapshot, but is restored to `active_users` on their next heartbeat refresh (`refreshLease`). (Verified: 3 assertions)
- [x] **Check 5: Connect - Snapshot Dispatch:** A connecting socket receives the `online_users` snapshot frame immediately after lease creation. (Verified: 3 assertions)
- [x] **Check 6: Connect - Zero-to-One Online Broadcast:** Connecting a user's first socket (`transition = true`) publishes `presence.online` on `relay:pubsub:presence`, causing other connected sockets to receive `{"type": "online", "payload": {"userId"}}`. (Verified: 2 assertions)
- [x] **Check 7: Connect - Secondary Connection Suppression:** Connecting a user's second socket (`transition = false`) does **not** publish `presence.online` or emit a duplicate `online` frame. (Verified: 1 assertion)
- [x] **Check 8: Disconnect - Partial Disconnect Suppression:** Disconnecting one socket while another remains active for that user (`transition = false`) does **not** publish `presence.offline`. (Verified: 1 assertion)
- [x] **Check 9: Disconnect - One-to-Zero Offline Broadcast:** Disconnecting the sole remaining socket for a user (`transition = true`) publishes `presence.offline` to connected sockets with correct userId payload. (Verified: 2 assertions)
- [x] **Check 10: Sweeper - Discovery & Offline Cleanup:** An expired candidate injected into `active_users` is discovered by `PresenceSweeper`, swept via `sweepUser.lua`, and publishes `presence.offline` to connected sockets. (Verified: 2 assertions)
- [x] **Check 11: Sweeper - Valid Candidate Rescheduling:** An expired candidate that still has valid unexpired connections is rescheduled by `sweepUser.lua` to `maxValid > nowMs`, and emits **zero** offline events. (Verified: 2 assertions)
- [x] **Check 12: Sweeper - Individual Candidate Failure Isolation & Ambiguous Outcome Handling:** Both ambiguous outcome sub-cases verified: (1) Redis executes Lua mutation but response is lost (mutated candidate shifts left, next candidate swept without skip); (2) Redis never executes Lua script (unmutated candidate remains at offset, next candidate swept without skip). (Verified: 6 assertions)
- [x] **Check 13: Sweeper - Offline Publish Failure Isolation:** If `pubsub.publishPresenceOffline` throws after a successful `SWEPT_OFFLINE` result, the error is caught, the candidate remains cleaned in Redis, and the sweeper continues. (Verified: 2 assertions)
- [x] **Check 14: Sweeper - Starvation Reduction & Guard-Driven Offset Advancement:** When an unmutated failed candidate reappears at `queryOffset` in a subsequent batch query, the `processedCandidates` guard detects it, increments `queryOffset++`, and skips duplicate processing without re-executing `sweepUser`, advancing past the stubborn candidate to evaluate subsequent unvisited candidates. (Verified: 2 assertions)
- [x] **Check 15: Sweeper - Mid-Batch Cycle Budget Guard:** When candidate processing duration exceeds `CYCLE_BUDGET_MS`, the sweeper terminates the batch loop promptly and yields without blocking the event loop. (Verified: 1 assertion)
- [x] **Check 16: Sweeper - Re-entrancy & Terminal Lifecycle:** `start()` is idempotent; `stop()` before `start()` permanently terminates; `start()` after `stop()` safely returns false with a warning; repeated `stop()` calls in any lifecycle state consistently return the exact same settlement promise; manual trigger while sweeping skips duplicate execution. (Verified: 9 assertions)
- [x] **Check 17: Sweeper - Redis Outage & Recovery:** If Redis becomes unavailable, the sweeper catches the error without crashing, and resumes normal processing on the subsequent scheduled cycle when Redis recovers. (Verified: 1 assertion)
- [x] **Check 18: Pub/Sub - Payload Validation & Cross-Instance Routing:** An incoming `presence.online` on Gateway 1 is routed over Redis to Gateway 2; malformed payloads or invalid UUIDs are safely dropped by Zod schemas without crashing subscriber listeners. (Verified: 4 assertions)
- [x] **Check 19: Sweeper - Shutdown During Active Sweep (In-Flight Settlement & Ordering):** Start a sweep cycle, hold an in-flight Redis operation with a controlled latch, invoke `stop()`, verify no additional candidates are processed after stopping begins, verify `stop()` remains pending until the in-flight Redis operation settles, verify Pub/Sub and Redis teardown do not begin before `stop()` resolves, verify both teardowns occur strictly after sweeper settles using the actual production shutdown orchestration in `backend/src/index.js`, and verify repeated `stop()` calls return the exact same Promise. (Verified: 9 assertions)
- [x] **Check 20: Pub/Sub - `restoreSubscriptions` Unit Verification (All 3 Channels & Simulated Events):** Verify that `restoreSubscriptions` subscribes to `CHANNEL_MESSAGES`, `CHANNEL_MEMBERSHIP`, and `CHANNEL_PRESENCE`; verify simulated subscriber disconnect clears active subscriptions and bypasses cache without crashing; verify simulated `ready` event restores all three channels. (Verified: 7 assertions)
- [x] **Check 21: Pub/Sub - Actual Redis Subscriber Disconnection & Reconnection Integration:** Connect real subscriber client, invoke `subscriber.disconnect()` to drop the live TCP connection, verify disconnect clears active subscriptions; invoke `subscriber.connect()`, wait for `ready` event, and verify `restoreSubscriptions` successfully re-confirms `CHANNEL_PRESENCE` over the wire; publish a live `presence.online` event over Redis and verify receipt and broadcast to local WebSockets. (Verified: 6 assertions)
- [x] **Check 22: Snapshot/Event Initialization Race - Event Inversion & Reconnection:** Insert user with future score in Redis `active_users`; verify initial presence in snapshot; simulate an `offline` event arriving before the snapshot; verify the client set marks the user online due to race inversion according to the documented best-effort limitation without inventing new protocol events; remove candidate from Redis to represent user offline; take fresh snapshot with actual presence service; rebuild client set and verify candidate is absent. (Verified: 3 assertions)

## 7.1 Verification Execution Outcome

The full cumulative test suite (`npm run smoke`) was executed and passed with exit code 0:
- **Total Section 19 Assertions:** 75 passed, 0 failed, 0 skipped.
- **Preceding Sections (1–18):** 100% passed.
- **Process Exit Code:** 0.

---

# 8. Risks and Accepted Architectural Limitations

1. **Best-Effort Eventual Consistency:**
   Presence state is near-real-time and non-linearizable. Dropped Pub/Sub packets or snapshot race inversions can leave an already-connected client with stale presence state until reconnection.
2. **Non-Causal Event Ordering:**
   `occurredAt` is a wall-clock ISO timestamp subject to host clock skew; it does not provide distributed causal sequencing.
3. **No In-Band Resync Query:**
   Relay V1 does not support client presence polling or periodic snapshot broadcasts.
4. **Unbounded Redis Settlement on Shutdown:**
   If a Redis network operation stalls indefinitely, graceful shutdown may hang until external process supervision (or container orchestrators) terminates the process.

---

# 9. Acceptance Criteria Verification Summary

1. `PresenceSweeper` runs periodically, cleans expired candidates, avoids event-loop blocking, and respects the 5-second cycle budget. -> **VERIFIED** (Checks 10, 11, 14, 15)
2. `getOnlineSnapshot()` returns unexpired users, and safely suppresses snapshots above the parsed `PRESENCE_MAX_SNAPSHOT_USERS` ceiling with an `INTERNAL_ERROR` protocol frame. -> **VERIFIED** (Checks 1, 2, 3)
3. Redis Pub/Sub `relay:pubsub:presence` reliably propagates `online` and `offline` transitions across instances. -> **VERIFIED** (Checks 6, 9, 18, 20, 21)
4. WebSocket gateway correctly wires snapshots on connect and transition events on lease creation/removal. -> **VERIFIED** (Checks 5, 6, 7, 8, 9)
5. All 22 checks in Section 19 of `smoke.js` pass with exit code 0 alongside all prior sections (1–18). -> **VERIFIED** (75 assertions in Section 19, exit code 0)
6. Learning record `docs/learning/TASK_016.md` is authored following canonical Loop Engineering guidelines. -> **PENDING DEVELOPER ACCEPTANCE**

---

**TASK-016 IMPLEMENTATION STATUS: VERIFIED AND AWAITING DEVELOPER ACCEPTANCE**
