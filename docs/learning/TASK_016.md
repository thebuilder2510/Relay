# TASK-016: Presence Sweeper, Online Snapshots, and Pub/Sub Presence Events Learning Record

## 1. Task Overview

### 1.1 Problem Being Solved
In TASK-015, Relay V1 established the foundation for Redis-backed connection leases, companion keys, atomic Lua operations (`createLease`, `refreshLease`, `removeLease`, `sweepUser`), and per-connection promise serialization. However, three critical architectural gaps remained:
1. **Accumulation of Orphaned / Expired Presence Records:** If a client drops network connectivity abruptly, crashes, loses power, or if a backend instance terminates without executing clean socket close handshakes, the user's connection lease will expire logically in Redis (`score <= nowMs`), but no process actively cleans up the expired records or notifies other users. Without an active background worker, stale entries accumulate in `relay:presence:active_users` indefinitely.
2. **Lack of Initial Presence State for Connecting Clients:** When a client establishes a WebSocket connection, it requires an authoritative snapshot of who is currently online (`online_users`) to populate the user interface. Without a dedicated query mechanism, clients would be blind to existing online users until those users experienced a new state transition.
3. **Absence of Cross-Instance Presence Event Fan-Out:** In a distributed multi-instance deployment, when a user transitions from offline to online (or vice versa) on Instance A, WebSockets connected to Instance B had no mechanism to receive that state change.

### 1.2 Scope and Responsibilities of TASK-016
TASK-016 resolves these gaps by implementing:
- **`PresenceSweeper`:** An autonomous, background periodic worker that sweeps expired presence records from `active_users` every 15 seconds, evaluates candidates via the atomic `sweepUser.lua` script, yields to the Node.js event loop between batches, enforces a 5-second cycle budget, prevents duplicate candidate processing under dynamic sorted-set mutations, and coordinates graceful shutdown.
- **`getOnlineSnapshot()`:** A high-performance, non-blocking query mechanism on `PresenceRepository` and `PresenceService` that queries unexpired users from `active_users` using authoritative Redis server time, enforcing a parsed safety capacity ceiling (`PRESENCE_MAX_SNAPSHOT_USERS`) with truncation detection.
- **Presence Pub/Sub Integration:** A dedicated Redis Pub/Sub channel (`relay:pubsub:presence`) broadcasting validated `presence.online` and `presence.offline` events across all application instances, with subscriber reconnection and automatic subscription restoration.
- **WebSocket Gateway Wiring:** Delivering the `online_users` snapshot to connecting clients, triggering `presence.online` broadcasts on zero-to-one connection transitions, emitting structured `INTERNAL_ERROR` frames on snapshot capacity overflow without dropping sockets, and broadcasting `presence.offline` on one-to-zero disconnects or background sweeper evictions.
- **Graceful Shutdown Orchestration:** Integrating sweeper teardown into the production shutdown pipeline in `backend/src/index.js`, awaiting in-flight Redis operations, and extracting `createShutdownHandler` for deterministic integration testing.

---

## 2. Architecture and Component Responsibilities

Relay V1 organizes presence around a layered modular monolith where transport, domain logic, persistence, and messaging maintain strict boundaries:

```
+-----------------------------------------------------------------------------+
|                            WebSocket Gateway                                |
|  - Manages live client WebSocket connections (ws)                           |
|  - Dispatches initial 'online_users' snapshot frame on connect               |
|  - Broadcasts 'online' and 'offline' frames to local sockets                |
+-----------------------------------------------------------------------------+
        |                                                 ^
        | creates/removes leases                          | receives Pub/Sub
        v                                                 | events
+-----------------------------+               +-------------------------------+
|       PresenceService       |               |         PubSubManager         |
|  - Business rules & gating  |               |  - Dedicated IORedis sub/pub  |
|  - getOnlineSnapshot()      |               |  - relay:pubsub:presence      |
|  - sweepUser()              |               |  - Zod payload validation     |
+-----------------------------+               +-------------------------------+
        |                     ^                               ^
        | reads/writes        | sweeps candidates             | publishes
        v                     |                               | transitions
+-----------------------------+-------+       +---------------+---------------+
|     PresenceRepository      |       |       |        PresenceSweeper        |
|  - Raw Redis queries        |       +------>|  - 15-second background loop  |
|  - getActiveUsers() (range) |               |  - Expired candidate discovery|
|  - getOnlineSnapshot()      |               |  - Batching & budget guard    |
+-----------------------------+               +-------------------------------+
        |
        v
+-----------------------------------------------------------------------------+
|                                    Redis                                    |
|  - relay:presence:active_users (ZSET: score = max lease expiry)             |
|  - relay:presence:user:<userId>:connections (ZSET: score = lease expiry)    |
|  - relay:presence:connection:<connId> (STRING: owning userId, TTL 90s)      |
+-----------------------------------------------------------------------------+
```

### Component Responsibility Matrix
- **`PresenceService` (`backend/src/modules/presence/service.js`):** Owns domain logic, lease timeouts, snapshot limits, and operation orchestration. Acts as the boundary for controllers and gateway handlers.
- **`PresenceSweeper` (`backend/src/modules/presence/sweeper.js`):** Autonomous background engine managing discovery, batching, offsets, in-cycle deduplication, budget constraints, and lifecycle state.
- **`PresenceRepository` (`backend/src/modules/presence/repository.js`):** Encapsulates direct Redis client operations, parameterized ZSET range queries, and Lua script invocations.
- **`PubSubManager` (`backend/src/ws/pubsub.js`):** Manages dedicated Redis subscriber and publisher clients, handles channel multiplexing (`CHANNEL_MESSAGES`, `CHANNEL_MEMBERSHIP`, `CHANNEL_PRESENCE`), deserializes JSON, validates envelopes against Zod schemas, and dispatches events to `ConnectionManager`.
- **`ConnectionManager` (`backend/src/ws/connectionManager.js`):** Maintains the in-memory registry of locally active WebSocket connections by `userId` and `connectionId`, supporting targeted delivery and broadcast.
- **`WebSocket Gateway` (`backend/src/ws/gateway.js`):** Manages connection lifecycle, enforces authentication and rate limits, coordinates zero-to-one and one-to-zero presence transitions, and formats outbound WebSocket protocol frames.
- **`Bootstrap & Shutdown Orchestration` (`backend/src/bootstrap.js`, `backend/src/index.js`):** Composes dependencies, wires shared caches, registers OS signal handlers (`SIGTERM`, `SIGINT`), and executes ordered graceful teardown, backed by a process-level watchdog timer.

---

## 3. Presence Sweeper

### 3.1 Why Background Cleanup Is Needed
In distributed presence systems based on expiring leases:
- Redis sorted set members do not support individual per-member TTLs. A sorted set key will not expire or delete its members automatically when a timestamp score passes.
- While `userConnsKey` cleans expired leases opportunistically during subsequent `createLease`, `refreshLease`, or `removeLease` operations, an inactive user whose connection drops abruptly will never trigger an opportunistic read or write.
- Without a background sweeper, dead members linger in `relay:presence:active_users`, corrupting online snapshots and leaking Redis memory. Furthermore, `presence.offline` events would never be broadcast for ungracefully disconnected clients.

### 3.2 Candidate Discovery via Redis ZSET
The sweeper queries the global acceleration index `relay:presence:active_users` where each member is a `userId` and the score is the maximum lease expiration timestamp across that user's valid connections:
```javascript
const batch = await this.presenceRepository.getActiveUsers({
  client: this.redis,
  minScore: '-inf',
  maxScore: nowMs,
  offset: queryOffset,
  limit: this.batchSize,
});
```
- **Authoritative Server Time:** `nowMs` is derived from Redis `TIME` (`redis.call('TIME')`), not local Node.js system time, preventing host clock drift from prematurely selecting valid leases.
- **Candidate Filter:** The range `-inf` to `nowMs` selects only users whose maximum lease expiration timestamp is in the past.

### 3.3 Batch Processing and Dynamic Offset Accounting
Sorting set pagination under concurrent mutations presents a classic offset-drift challenge:
1. **The Left-Shift Mutation (`SWEPT_OFFLINE` or `RESCHEDULED`):**
   - When `sweepUser(userId)` evaluates an expired candidate with zero valid connections, it atomically removes the user from `active_users` via `ZREM`.
   - When `sweepUser(userId)` evaluates a candidate that still has unexpired connections, it updates the member's score to `maxValid > nowMs` via `ZADD`.
   - In both cases, the member leaves the `-inf` to `nowMs` window. All subsequent elements in the sorted set shift left by one position.
   - **Rule:** If an element leaves the query window, `queryOffset` **must not** be incremented (`queryOffset` remains unchanged). Incrementing the offset in this case would skip the immediate next candidate!
2. **The Unmutated Candidate (`UNTOUCHED` or Precondition Failed):**
   - If a candidate remains in the `-inf` to `nowMs` range (e.g., an error occurred or the candidate could not be mutated), the candidate remains at its current index.
   - **Rule:** To avoid querying the same stuck candidate repeatedly in the next batch of the same cycle, `queryOffset++` must be incremented.

### 3.4 In-Cycle Duplicate Prevention & Ambiguous Redis Outcomes
A distributed system must account for ambiguous network outcomes:
- **The Ambiguity:** When Node.js dispatches a network command to Redis, the TCP socket might fail or timeout after Redis executed the command but before the response arrived back at the client.
- **The Danger:** If the sweeper assumes a thrown error means the candidate was unmutated, it would advance `queryOffset++`. If Redis actually committed the `ZREM`, advancing the offset skips the next candidate. Conversely, if it assumes the candidate was removed, it does not advance the offset, potentially looping infinitely over an unmutated candidate.
- **The Guard Architecture:**
  1. The sweeper maintains `processedCandidates = new Set()` scoped to the active cycle.
  2. Every candidate is added to `processedCandidates.add(userId)` **prior** to invoking `sweepUser(userId)`.
  3. When querying subsequent batches in the same cycle, the sweeper checks `if (processedCandidates.has(userId))`.
  4. If a candidate reappears in a subsequent batch query due to offset shift or uncommitted error, the guard detects it, executes `queryOffset++`, and continues without duplicate invocation.

### 3.5 Cycle Budget Guard and Event Loop Yielding
To prevent the sweeper from monopolizing the single-threaded Node.js event loop or starving HTTP/WebSocket traffic:
- **Cycle Budget:** Monitored via `performance.now()`, which provides a monotonic time source for measuring elapsed duration unaffected by system wall-clock adjustments. If `performance.now() - cycleStart >= PRESENCE_CYCLE_BUDGET_MS` (5000ms), the sweeper terminates the batch loop immediately and yields.
- **Batch Bound:** Capped at `PRESENCE_MAX_BATCHES_PER_CYCLE = 10` batches of `PRESENCE_SWEEP_BATCH_SIZE = 100` (maximum 1,000 candidates per cycle).
- **Event Loop Yielding:** Between batches, the sweeper yields execution via:
  ```javascript
  await new Promise((resolve) => setImmediate(resolve));
  ```
  This returns control to the Node.js event loop, allowing I/O polling, incoming WebSocket frames, and HTTP requests to process before the next batch query executes.

### 3.6 Reentrancy Protection
If a sweep cycle encounters network latency and exceeds the 15-second interval timer, `runCycle()` must not execute concurrently:
```javascript
if (this._isSweeping || this._isStopping || this._state === 'TERMINATED') {
  return;
}
```
The `_isSweeping` guard ensures that cycles never overlap. Subsequent timer ticks are skipped cleanly until the active cycle settles.

### 3.7 Why Starvation Freedom Is Not Guaranteed
`PresenceSweeper` is a best-effort garbage collection mechanism. It does **not** provide mathematical starvation freedom:
- If more than 1,000 users expire simultaneously, or if new expired candidates are continually added at lower scores than existing candidates, the budget or batch ceiling will trigger.
- Some expired candidates may remain in `active_users` across multiple cycles before being reached. This trade-off is intentional: application availability and event loop responsiveness strictly take precedence over instantaneous cleanup.

---

## 4. Online Snapshot

### 4.1 How `getOnlineSnapshot()` Works
The online snapshot queries the global `relay:presence:active_users` sorted set to return users who have an unexpired score:
```javascript
async getOnlineSnapshot({ client, limit = PRESENCE_MAX_SNAPSHOT_USERS } = {}) {
  const timeRes = await client.time();
  const nowMs = Number(timeRes[0]) * 1000 + Math.floor(Number(timeRes[1]) / 1000);
  const minScore = `(${nowMs}`;
  const maxScore = '+inf';

  // Query limit + 1 to detect truncation in a single round-trip
  const users = await client.zrangebyscore(
    PRESENCE_ACTIVE_USERS_KEY,
    minScore,
    maxScore,
    'LIMIT',
    0,
    limit + 1
  );

  const isTruncated = users.length > limit;
  if (isTruncated) {
    users.pop();
  }

  return { users, isTruncated };
}
```

Importantly, `getOnlineSnapshot()` does **not** inspect individual per-user connection keys (`userConnsKey`) and therefore does not guarantee a complete enumeration of all currently online users. `relay:presence:active_users` functions strictly as an acceleration and discovery index: if an index entry is missing or desynchronized (e.g., due to an interrupted write or artificial deletion), the user will be omitted from the snapshot even if they hold active, valid connection leases in their authoritative `userConnsKey`. The user is restored to `active_users` (and subsequent snapshots) only upon their next heartbeat (`refreshLease`) or next lease mutation.

### 4.2 Query Semantics and Boundary Conditions
- **Strict Inequality (`(nowMs`):** The open interval prefix `(` ensures that only users with scores strictly greater than the current Redis server time are returned (`score > nowMs`). Users whose lease expires at exactly `nowMs` (`score == nowMs`) or in the past (`score < nowMs`) are strictly excluded.
- **Single Round-Trip Truncation Detection:** By requesting `limit + 1` entries, the repository determines whether the active population exceeds `limit` without executing an extra `ZCARD` or `ZCOUNT` command.

### 4.3 Snapshot Limit and Truncation Behavior
- **Configurable Limit:** `PRESENCE_MAX_SNAPSHOT_USERS` is parsed and validated at startup via Zod in `backend/src/config/env.js` (defaulting to 10,000).
- **Capacity Overflow Contract:** If `isTruncated === true`, the system refuses to send an incomplete or misleading snapshot to the client. The WebSocket gateway catches `isTruncated`, logs a warning, and emits a structured error frame:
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
- **Connection Retention:** The client socket is **not** closed on snapshot capacity overflow. Sockets remain open to send and receive messages; only the initial presence snapshot is withheld.

### 4.4 Best-Effort Nature of Snapshots
The snapshot is inherently non-linearizable and best-effort:
- In `getOnlineSnapshot()`, Redis `TIME` (`client.time()`) and `ZRANGEBYSCORE` are separate sequential commands dispatched over the network. They do not execute within a single atomic Lua script or transaction.
- Consequently, the result is a best-effort view evaluated against the Redis timestamp obtained *before* the range query executed. Mutations to `active_users` (such as new leases created or expired leases removed) that occur between the `TIME` reading and the `ZRANGEBYSCORE` execution will be reflected against that earlier timestamp boundary.
- Furthermore, a user may disconnect or connect immediately after the query; their state changes are delivered asynchronously via subsequent Pub/Sub events without distributed linearizability.

---

## 5. Redis Pub/Sub Presence Events

### 5.1 Event Types and Envelope Structure
Relay V1 uses structured, versioned Pub/Sub envelopes over Redis:
- **Channel:** `relay:pubsub:presence`
- **Events:**
  - `presence.online`: Published when a user's connection count transitions from `0 -> 1`.
  - `presence.offline`: Published when a user's connection count transitions from `1 -> 0` (via socket disconnect or background sweep).

#### Serialized Pub/Sub Envelope Schema
```json
{
  "event": "presence.online",
  "version": 1,
  "payload": {
    "userId": "123e4567-e89b-12d3-a456-426614174000",
    "occurredAt": "2026-11-16T16:00:00.000Z"
  }
}
```

#### Outbound WebSocket Protocol Frames
When received from Redis Pub/Sub, the gateway formats and broadcasts events to all locally connected sockets:
```json
// Online Frame
{
  "type": "online",
  "payload": {
    "userId": "123e4567-e89b-12d3-a456-426614174000"
  }
}

// Offline Frame
{
  "type": "offline",
  "payload": {
    "userId": "123e4567-e89b-12d3-a456-426614174000"
  }
}
```

### 5.2 Cross-Instance Event Propagation
In a multi-instance cluster:
1. User Alice connects to Gateway Instance 1.
2. Gateway Instance 1 executes `createLease`, which returns `transition: true` (0 -> 1).
3. Gateway Instance 1 publishes `presence.online` to `relay:pubsub:presence`.
4. Redis Pub/Sub routes the message to all instances subscribed to `relay:pubsub:presence`.
5. Gateway Instance 2 receives the event via its dedicated Redis subscriber client, validates the payload against `presencePubSubPayloadSchema`, and broadcasts `{"type": "online", "payload": {"userId": "alice"}}` to all local WebSockets.

### 5.3 Subscriber Connection Lifecycle and Fault Tolerance
Relay V1 uses a dedicated `ioredis` subscriber instance managed by `PubSubManager`:
- **Disconnect (`close`, `end`, `reconnecting`):** Marks all active channel subscriptions inactive (`isSubscribed = false`), increments `connectionGeneration`, bypasses caches, and logs a warning. The application does not crash.
- **Reconnect (`ready`):** When the TCP connection restores, `ioredis` emits `'ready'`. The handler triggers `restoreSubscriptions(generation)`, which issues `await subscriber.subscribe(CHANNEL_MESSAGES, CHANNEL_MEMBERSHIP, CHANNEL_PRESENCE)`.
- **Malformed Envelopes:** Malformed JSON strings or invalid UUIDs in payloads are safely dropped by Zod schema validation without terminating the socket or crashing the listener.

### 5.4 Why Redis Pub/Sub Does Not Guarantee Delivery or Replay
Redis Pub/Sub is a pure **at-most-once push** mechanism:
- Redis does not buffer, queue, or persist Pub/Sub messages to disk.
- If an instance is disconnected or in the process of reconnecting when a presence event is published, that event is lost permanently for that instance.
- Relay V1 explicitly accepts this constraint: presence is inherently near-real-time and eventual. Exact state reconciliation occurs when a client reconnects and fetches a fresh snapshot.

---

## 6. WebSocket Integration

### 6.1 Initial Snapshot Dispatch Sequence
1. Client establishes WebSocket connection with a valid JWT cookie.
2. Gateway extracts `userId`, generates a unique `connectionId`, and calls `presenceService.createLease(userId, connectionId)`.
3. If `createLease` reports `transition === true`, the gateway publishes `presence.online` over Redis Pub/Sub.
4. The gateway calls `presenceService.getOnlineSnapshot()`.
5. The gateway sends the initial frame to the newly connected socket:
   ```json
   {
     "type": "online_users",
     "payload": {
       "users": ["uuid-1", "uuid-2"]
     }
   }
   ```

### 6.2 Connection Count Transitions
Presence events are emitted **only** on state boundaries:
- **Zero-to-One Transition (`0 -> 1`):** User opens their first connection $\to$ emit `presence.online`.
- **Secondary Connection (`1 -> 2`):** User opens a second tab $\to$ `transition: false` $\to$ emit **no** events.
- **Partial Disconnect (`2 -> 1`):** User closes one tab $\to$ `transition: false` $\to$ emit **no** events.
- **One-to-Zero Transition (`1 -> 0`):** User closes their last tab $\to$ emit `presence.offline`.
- **Sweeper Eviction:** Sweeper detects all connections expired $\to$ emit `presence.offline`.

### 6.3 The Snapshot/Event Initialization Race
Because snapshot retrieval and Pub/Sub event broadcasting operate over decoupled paths, an ordering inversion can occur:
1. User Bob is online.
2. Alice connects. Gateway queries `getOnlineSnapshot()`, which includes Bob.
3. Simultaneously, Bob disconnects. `presence.offline` is published and delivered to Alice's socket *before* Alice's initial snapshot frame finishes serializing over WebSocket TCP.
4. Alice's client receives `offline(Bob)` and removes Bob from its local presence set.
5. A millisecond later, Alice's client receives the delayed `online_users([Bob, ...])` frame and adds Bob back to its presence set.
6. Bob is now falsely marked online on Alice's client.

### 6.4 Reconnection and Reconciliation Opportunities
Relay V1 explicitly documents this race inversion as an **accepted limitation of best-effort presence tracking**:
- There is no atomic synchronization barrier, distributed vector clock, or message replay mechanism between snapshot delivery and Pub/Sub events.
- Re-establishing a WebSocket connection and obtaining a fresh `online_users` snapshot provides an opportunity to reconcile a client set that has become stale due to dropped events or race inversions.
- However, convergence is not mathematically guaranteed. Because the snapshot and event delivery paths remain decoupled, the exact same snapshot/event ordering race can recur upon reconnection if state transitions coincide with connection initialization.

---

## 7. Consistency and Failure Scenarios

### Guarantees vs. Best-Effort Matrix
| Behavior | Architectural Guarantee | Limitation / Failure Mode |
| :--- | :--- | :--- |
| **Lease Expiry** | Atomic via Redis Lua & Redis `TIME`. | Background sweeping is required to prune `active_users`. |
| **Snapshot Accuracy** | Excludes expired entries (`score <= nowMs`). | Evaluated against pre-query Redis timestamp; missing index entries omitted. |
| **Snapshot Capacity** | Caps at `PRESENCE_MAX_SNAPSHOT_USERS`. | Above capacity, returns `INTERNAL_ERROR` without socket drop. |
| **Event Delivery** | Broadcasts to active, connected subscribers. | At-most-once; dropped if Redis disconnects during publish. |
| **Sweeper Deduplication** | In-cycle `processedCandidates` guard. | Cross-cycle starvation possible under heavy load. |
| **Shutdown Cleanliness** | In-flight Redis operations settle before quit. | Awaiting in-flight Redis operations is not inherently bounded; stalled commands depend on external process-level watchdog termination. |

### Failure Scenarios Handled
1. **Redis Server Outage:** `PresenceSweeper.runCycle()` wraps repository calls in `try/catch`. If Redis throws `ECONNREFUSED`, the error logs at `warn` level; the sweeper does not crash and retries on the next 15-second tick.
2. **Pub/Sub Publish Failure During Sweep:** If `sweepUser` succeeds (`SWEPT_OFFLINE`) but `pubsub.publishPresenceOffline` throws a network exception, the candidate remains cleaned in Redis. The publication error is caught and logged; the sweeper continues to subsequent candidates.
3. **Ambiguous Redis Mutation:** If `sweepUser` encounters a network error, `processedCandidates` ensures the candidate is not re-evaluated within the same cycle, while `queryOffset` accounts for whether the candidate was removed or retained.

---

## 8. Lifecycle and Graceful Shutdown

### 8.1 PresenceSweeper Lifecycle State Machine

```
      +-------------+
      |   INITIAL   |
      +------+------+
             |
             | start()
             v
      +-------------+        stop()        +--------------+
      |   RUNNING   | -------------------> |   STOPPING   |
      +------+------+                      +-------+------+
             |                                     |
             |                                     | in-flight cycle settles
             | stop() before start()               v
             +---------------------------> +--------------+
                                           |  TERMINATED  |
                                           +--------------+
```

- **`INITIAL`:** Sweeper constructed. Timer is not running. Calling `stop()` transitions immediately to `TERMINATED` and returns a resolved promise.
- **`RUNNING`:** 15-second `setInterval` active. Calling `start()` is idempotent. Calling `stop()` transitions to `STOPPING`.
- **`STOPPING`:** Interval timer cleared (`clearInterval`). In-flight batch loop detects `this._isStopping === true` and breaks out of candidate processing immediately. Awaits `this._activeCyclePromise`.
- **`TERMINATED`:** Settled. Calling `start()` is rejected with a warning and returns `false`. Repeated calls to `stop()` consistently return the exact same settlement promise instance.

### 8.2 Production Shutdown Ordering
In `backend/src/index.js`, resources are shut down in strict topological order to prevent in-flight operations from using closed connections:
1. **HTTP Server (`server.close()`):** Stop accepting new connections; drain in-flight requests.
2. **WebSocket Gateway (`gateway.closeGateway()`):** Close all active WebSockets with code `1001` (`Server shutting down`).
3. **Presence Sweeper (`presenceSweeper.stop()`):** Wait for active Redis sweep cycle and in-flight Lua operations to settle.
4. **Pub/Sub Subscriber (`pubsub.close()`):** Unsubscribe from channels and close dedicated subscriber client.
5. **PostgreSQL Pool (`pool.end()`):** Drain database pool.
6. **Redis Publisher (`redis.quit()`):** Close shared Redis client.

### 8.3 Shutdown Guarantees and Watchdog Safeguard
- **Unbounded In-Flight Settlement:** Invoking `presenceSweeper.stop()` causes the sweeper to wait for in-flight work and underlying Redis network operations to settle. This wait is **not inherently bounded** by the sweeper: if an in-flight Redis Lua operation or network socket stalls indefinitely without a driver-level timeout, `stop()` (and consequently the graceful shutdown pipeline) will remain pending indefinitely.
- **Process-Level Watchdog Safeguard:** To prevent frozen containers or orphaned processes in production, `backend/src/index.js` initiates an unref'd 10-second watchdog timer (`setTimeout(..., 10000)`). If cleanup does not finish within 10 seconds, the watchdog forces process termination via `process.exit(signal === 'STARTUP_FAILURE' ? 1 : 0)`. When shutdown is triggered by `STARTUP_FAILURE`, the watchdog forces exit code `1` to report failure to process supervisors; for standard OS termination signals like `SIGTERM` or `SIGINT`, the watchdog exits with code `0`. This watchdog is strictly an external, process-level forced-termination safeguard—it is **not** an architectural guarantee that graceful cleanup completes within 10 seconds.

### 8.4 `createShutdownHandler()` Architecture
To test the actual production shutdown orchestration without relying on hand-rolled mock pipelines, `backend/src/index.js` exports:
```javascript
export function createShutdownHandler(deps = {}) {
  let shutdownPromise = null;
  return async function shutdown(signal = 'SIGTERM') {
    // Executes Steps 1-6 using deps or production singletons
  };
}
export const shutdown = createShutdownHandler();
```
- In production, `shutdown` uses the module-level singletons.
- In tests, `createShutdownHandler` accepts instrumented spies (`presenceSweeper`, `pubsub`, `redis`), verifying that Pub/Sub and Redis teardowns do not begin while `presenceSweeper.stop()` is pending.

---

## 9. Testing and Verification

Section 19 of `backend/scripts/smoke.js` implements 22 comprehensive verification scenarios:

### Detailed Breakdown of Section 19 Verification Checks
1. **Check 1: Snapshot - Empty State (3 assertions):** Verifies `getOnlineSnapshot()` returns an empty array, `isTruncated === false`, and array type when Redis has zero active users.
2. **Check 2: Snapshot - Expiry Filtering (4 assertions):** Verifies that users with future scores (`score > nowMs`) are included, while expired candidates (`score < nowMs`) and boundary candidates (`score == nowMs`) are strictly excluded.
3. **Check 3: Snapshot - Capacity Overflow Handling (2 assertions):** Injects candidates above `limit = 2`, verifying `isTruncated === true` and the returned array is capped at 2.
4. **Check 4: Snapshot - Missing Index Entry Behavior (3 assertions):** Verifies that a user artificially removed from `active_users` is omitted from snapshots, but is restored to `active_users` upon their next heartbeat (`refreshLease`).
5. **Check 5: Connect - Snapshot Dispatch (3 assertions):** Verifies that a newly connecting WebSocket client receives the `online_users` frame immediately upon connection.
6. **Check 6: Connect - Zero-to-One Online Broadcast (2 assertions):** Verifies that connecting a user's first socket publishes `presence.online`, received by other connected sockets.
7. **Check 7: Connect - Secondary Connection Suppression (1 assertion):** Verifies that opening a second socket for the same user does **not** publish or broadcast a duplicate `online` frame.
8. **Check 8: Disconnect - Partial Disconnect Suppression (1 assertion):** Verifies that closing one socket while another remains active for that user does **not** emit an `offline` frame.
9. **Check 9: Disconnect - One-to-Zero Offline Broadcast (2 assertions):** Verifies that closing a user's final socket publishes `presence.offline` and broadcasts to remaining sockets.
10. **Check 10: Sweeper - Discovery & Offline Cleanup (2 assertions):** Injects an expired candidate into `active_users`, runs `testSweeper.runCycle()`, and asserts candidate removal and `offline` event broadcast.
11. **Check 11: Sweeper - Valid Candidate Rescheduling (2 assertions):** Injects an expired candidate that still has valid connection leases; verifies the sweeper reschedules the candidate to `maxValid > nowMs` and emits zero offline events.
12. **Check 12: Sweeper - Ambiguous Outcome & Failure Isolation (6 assertions):** Verifies both ambiguous outcome sub-cases:
    - *Sub-case 1:* Redis executes Lua script but client drops response (committed mutation shifts left; next candidate swept without skip).
    - *Sub-case 2:* Network error before Redis execution (uncommitted mutation remains; in-cycle guard prevents repeat execution; next candidate swept).
13. **Check 13: Sweeper - Offline Publish Failure Isolation (2 assertions):** Verifies that if Pub/Sub publishing fails after `sweepUser`, the candidate remains cleaned in Redis and the sweeper does not crash.
14. **Check 14: Sweeper - Guard-Driven Offset Advancement (2 assertions):** Proves that when an unmutated failed candidate reappears at `queryOffset`, the guard increments `queryOffset++` and evaluates subsequent candidates rather than starving the cycle.
15. **Check 15: Sweeper - Mid-Batch Cycle Budget Guard (1 assertion):** Injects an artificial delay into `sweepUser`; asserts the batch loop terminates promptly when `performance.now() - cycleStart >= cycleBudgetMs`.
16. **Check 16: Sweeper - Reentrancy & Terminal Lifecycle (9 assertions):** Tests the 4-state lifecycle machine: idempotent `start()`, `stop()` before `start()`, rejection of `start()` on terminated instances, and identical promise instance returns across repeated `stop()` calls.
17. **Check 17: Sweeper - Redis Outage & Recovery (1 assertion):** Injects a broken Redis client throwing `ECONNREFUSED`; verifies `runCycle()` handles the outage gracefully without throwing.
18. **Check 18: Pub/Sub - Cross-Instance Routing & Zod Validation (4 assertions):** Spins up a secondary HTTP server and gateway; publishes `presence.online` on Instance 1; asserts receipt on Instance 2; publishes malformed JSON and invalid UUIDs, verifying safe rejection without terminating sockets.
19. **Check 19: Sweeper - Shutdown During Active Sweep (9 assertions):** Holds an active in-flight Redis operation via controlled latch; triggers `actualShutdown19('SIGTERM')`; asserts:
    - Repeated `stop()` calls return the exact same Promise instance.
    - `stop()` remains pending while the Redis operation is held.
    - Pub/Sub teardown does not begin before `stop()` resolves.
    - Redis teardown does not begin before `stop()` resolves.
    - No additional candidates are dispatched after stopping begins.
    - Sweeper reaches `TERMINATED` after latch release.
    - Pub/Sub and Redis teardowns execute strictly after sweeper settles.
20. **Check 20: Pub/Sub - `restoreSubscriptions` Unit Verification (7 assertions):** Verifies initial subscriptions to all 3 channels; simulates `'close'` event and verifies subscriptions cleared; simulates `'ready'` event and verifies all 3 channels restored.
21. **Check 21: Pub/Sub - Real Redis Disconnect/Reconnect Integration (6 assertions):** Drops live TCP connection via `recSub21.disconnect()`; reconnects via `recSub21.connect()`; verifies `'ready'` event and live presence event delivery over the reconnected subscriber.
22. **Check 22: Snapshot/Event Initialization Race Reconciliation (3 assertions):** Injects an active user into Redis; captures the initial snapshot; simulates an `offline` event arriving prior to the snapshot frame; verifies client set inversion; removes user from Redis; requests fresh snapshot via actual presence service; verifies user absence on reconnect.

### Final Verification Results
- **Section 19 Assertions:** 75 passed, 0 failed, 0 skipped.
- **Cumulative Test Suite:** Sections 1–19 passed 100%.
- **Exit Code:** `0`.

---

## 10. Problems Encountered and Debugging Lessons

### Problem 1: Frame Race in Section 8 Smoke Tests
- **Symptom:** Existing WebSocket tests in Section 8 (`Malformed JSON returns error event` and `Non-snake_case event type`) intermittently failed with protocol mismatches.
- **Root Cause:** Section 8 used unpredicated `ws2.once('message')` listeners. In TASK-016, connecting a socket immediately dispatches an asynchronous `online_users` snapshot frame or `online` transition broadcast. The unpredicated listener consumed the snapshot frame instead of the expected error response.
- **Fix:** Replaced unpredicated `once('message')` with predicated `waitForWsMessage(ws, predicate)` filtering for `m.type === 'error'`.
- **Lesson:** In event-driven systems where background or initialization frames are emitted asynchronously on connect, test assertions must never use bare message listeners. Always use predicated matchers that filter by message type and request ID.

### Problem 2: Presence Frame Pollution in Typing Indicators (Section 16)
- **Symptom:** Section 16 typing indicator assertions failed because `aliceFrames` and `bobFrames` contained unexpected messages.
- **Root Cause:** Background presence transition frames (`online`, `offline`, `online_users`) were captured by global frame collectors in Section 16.
- **Fix:** Filtered out presence frames in the message collection handlers:
  ```javascript
  if (p.type !== 'online_users' && p.type !== 'online' && p.type !== 'offline') frames.push(p);
  ```
- **Lesson:** Shared test sockets that listen to broad event streams must explicitly filter out orthogonal protocol events introduced by newly integrated modules.

### Problem 3: Secondary Gateway Dependency Injection Failure in Check 18
- **Symptom:** Check 18 failed with `createWebSocketGateway requires an explicit membershipCache instance`.
- **Root Cause:** The test helper passed `pubsub18_2.membershipCache` to `createWebSocketGateway`. However, `createPubSub` is a closure-based factory that does not expose its internal dependencies as public properties, resulting in `undefined`.
- **Fix:** Explicitly instantiated `cache18_2 = createMembershipCache()` and passed the shared instance to both `createPubSub` and `createWebSocketGateway`.
- **Lesson:** Respect encapsulation. Do not assume factory objects expose their internal wiring on `this`. Always pass shared dependencies explicitly at the composition root.

### Problem 4: Cross-Instance User ID Mismatch in Check 18
- **Symptom:** Check 18 failed: `[FAIL] Check 18: Cross-instance payload has correct userId`.
- **Root Cause:** When `ws18_gateway2` connected, its own 0->1 transition published a `presence.online` event for `testUser18.id`. The test receiver captured this local transition instead of the target cross-instance event (`crossUserId`).
- **Fix:** Replaced the unpredicated listener with a predicated filter:
  ```javascript
  waitForWsMessage(ws18_gateway2, (m) => m.type === 'online' && m.payload?.userId === crossUserId);
  ```
- **Lesson:** On multi-user or multi-instance message buses, concurrent events for different entities are expected. Never assert on the "next" message; assert on the message matching the specific correlation identifier.

### Problem 5: Missing IP Invariant in Check 21 Mock Socket
- **Symptom:** Check 21 failed because `recCm21.register` silently rejected the mock socket.
- **Root Cause:** `ConnectionManager.register` enforces the invariant `if (!userId || !clientIp) return;`. The test fixture provided a mock socket without `clientIp`.
- **Fix:** Added `clientIp: '127.0.0.1'` to the test socket fixture.
- **Lesson:** Domain and connection managers frequently enforce security or rate-limiting invariants (like client IP tracking). Test fixtures must satisfy all structural invariants.

### Problem 6: Check 22 Artificial Mocking Gap
- **Symptom:** The initial version of Check 22 asserted reconciliation against a random UUID that was never inserted into Redis.
- **Root Cause:** The test tested client set logic in isolation without testing Redis interaction, meaning `getOnlineSnapshot()` excluded the user regardless of whether reconciliation worked.
- **Fix:** Inserted `raceUser22` with a future score into `active_users`, verified presence in the actual snapshot, simulated the race inversion, removed the user from Redis, and proved that a fresh snapshot fetched via `presenceService` healed the client set.
- **Lesson:** Integration tests must verify actual state in the backing store rather than mocking both ends of a race condition.

### Problem 7: Check 19 Shutdown Orchestration and Failure Safety
- **Symptom:** The initial Check 19 manually duplicated the shutdown sequence (`simulateShutdownPipeline()`) rather than executing production code, and did not release the in-flight Redis latch in `finally`.
- **Root Cause:** Production shutdown in `backend/src/index.js` was hardcoded to module-level singletons, making it difficult to inject test spies without refactoring.
- **Fix:** Extracted `createShutdownHandler` in `backend/src/index.js` to allow instrumented dependency injection, and wrapped Check 19 in a `finally` block that unconditionally releases the latch and awaits background promises.
- **Lesson:** Production code should provide testable composition points for critical lifecycle pipelines, and test latches must always be released in `finally` blocks to prevent hanging the test suite on assertion failures.

---

## 11. Important Engineering Concepts to Understand

### 1. Redis Sorted Sets as Expiring Leases
In Redis, Sorted Sets (`ZSET`) order members by floating-point scores. By setting the score to an epoch millisecond timestamp, the set functions as a priority queue of expiring leases:
- `ZRANGEBYSCORE key -inf nowMs`: Efficiently discovers all expired candidates in $O(\log N + M)$ time.
- `ZRANGEBYSCORE key (nowMs +inf`: Efficiently retrieves all active, unexpired leases.
- `ZREMRANGEBYSCORE key -inf nowMs`: Prunes expired members atomically.

### 2. Redis Server Time Authority
In distributed systems, different machines experience clock skew due to virtualization, NTP adjustments, or hardware drift. Relying on host application time (`Date.now()`) leads to false expirations or premature evictions. Calling `redis.time()` ensures that all lease scoring, expirations, and range queries share an identical temporal reference point.

### 3. Background Workers and Periodic Scheduling
Background workers perform asynchronous maintenance decoupled from request/response lifecycles:
- Use `setInterval` with `unref()` or lifecycle wrappers so workers do not hold the Node.js event loop open during shutdown.
- Implement reentrancy guards (`_isSweeping`) to prevent overlapping cycles when an operation takes longer than the interval.
- Enforce execution budgets to ensure background tasks yield CPU time to latency-critical network traffic.

### 4. Idempotency in Lifecycle Management
An operation is idempotent if applying it multiple times produces the same result as applying it once:
- `start()` when already running returns immediately without creating duplicate timers.
- `stop()` returns the exact same settlement promise instance across repeated calls, preventing duplicate teardown logic.

### 5. Eventual Consistency and Reconnection Opportunities
Unlike ACID transactions that provide immediate linearizability, eventually consistent systems guarantee that, in the absence of new updates, all replicas or clients will eventually converge to the same state. Relay V1 presence uses a best-effort, near-real-time model: snapshot/event ordering races may temporarily display stale status on clients. Reconnecting and fetching a fresh snapshot provides an opportunity to reconcile stale client state, although convergence is not guaranteed if race conditions recur during reconnect.

### 6. At-Most-Once Pub/Sub Delivery
Redis Pub/Sub provides no message persistence, acknowledgement, or replay. If a subscriber is disconnected when an event is published, the event is permanently lost. Distributed systems relying on at-most-once messaging must provide baseline query mechanisms (such as snapshots on connect) to recover lost state.

### 7. Promise Serialization
When multiple asynchronous operations target the same resource, `Promise.race()` with a timeout does not abort the underlying network call. Proper serialization chains operations sequentially onto a single promise chain, ensuring operations execute and settle in strict FIFO order.

### 8. Graceful Shutdown Orchestration
Graceful shutdown stops an application safely without dropping in-flight requests or corrupting data:
- Stop accepting new traffic first (HTTP, WebSockets).
- Allow in-flight operations to complete.
- Stop background workers by waiting for in-flight Redis operations to settle. This wait is not inherently bounded; if an underlying Redis command hangs, shutdown remains pending indefinitely.
- Close message brokers and external connections.
- Close database connection pools last.
- The 10-second watchdog timer provides an external, process-level forced-termination safeguard, but does not guarantee graceful completion within that duration.

### 9. Monotonic Clocks (`performance.now()`)
Wall-clock time (`Date.now()`) can jump backwards or forwards due to NTP synchronization or leap seconds. For measuring elapsed durations (such as the 5-second sweeper cycle budget), `performance.now()` provides a monotonic time source suitable for measuring elapsed durations and is not affected by wall-clock adjustments in the same way as `Date.now()`.

### 10. Integration Testing with Instrumented Dependencies
To test lifecycle sequences (such as verifying that component A terminates before component B without waiting for real timeouts), wrap the production pipeline in a factory function that accepts dependency overrides. This allows tests to pass instrumented dependencies with timestamp spies while executing the actual production orchestration logic.

---

## 12. Final Architecture Flow

### 12.1 PresenceSweeper Lifecycle State Machine
```
             +-----------------------+
             |        INITIAL        |
             +-----------+-----------+
                         |
                         | start()
                         v
             +-----------------------+
    +------> |        RUNNING        |
    |        +-----------+-----------+
    | start()            |
    | (idempotent)       | stop()
    +--------------------+
                         v
             +-----------------------+
             |       STOPPING        |
             | - Clear interval      |
             | - Break batch loop    |
             | - Await active cycle  |
             +-----------+-----------+
                         |
                         | Active cycle settles
                         v
             +-----------------------+
             |      TERMINATED       |
             | - start() -> false    |
             | - stop() -> cached P  |
             +-----------------------+
```

### 12.2 Expired Presence Cleanup Cycle
```
[Timer Tick / runCycle()]
        |
        v
Check re-entrancy (_isSweeping) -> If true, skip
        |
        v
Query Redis TIME -> nowMs
        |
        v
+-----------------------------------------------------------+
| While (batchesProcessed < 10 && elapsed < 5000ms)         |
|   1. Check _isStopping -> break if true                   |
|   2. Query ZRANGEBYSCORE active_users -inf nowMs (LIMIT)  |
|   3. If empty, break                                      |
|   4. For each userId in batch:                            |
|        - If processedCandidates.has(userId):              |
|            queryOffset++ (advance past candidate)         |
|            continue                                       |
|        - processedCandidates.add(userId)                  |
|        - Call presenceService.sweepUser(userId)           |
|        - If SWEPT_OFFLINE:                                |
|            publishPresenceOffline(userId)                 |
|            (queryOffset unchanged due to left-shift)      |
|        - If RESCHEDULED:                                  |
|            (queryOffset unchanged due to left-shift)      |
|        - If UNTOUCHED / ERROR:                            |
|            queryOffset++ (advance past candidate)         |
|   5. Yield event loop: await setImmediate()              |
|   6. batchesProcessed++                                   |
+-----------------------------------------------------------+
        |
        v
Reset _isSweeping -> Complete Cycle
```

### 12.3 Online/Offline Event Propagation Across Cluster
```
[Client Connects / Disconnects on Instance 1]
        |
        v
Execute createLease / removeLease Lua Script
        |
        v
Did connection count transition across 0 <-> 1 boundary?
        |
       YES
        |
        v
Publish event to Redis Pub/Sub: relay:pubsub:presence
        |
        +-----------------------------------+
        |                                   |
        v                                   v
[Instance 1 Subscriber]             [Instance 2 Subscriber]
        |                                   |
Validate payload via Zod            Validate payload via Zod
        |                                   |
Broadcast to local WebSockets       Broadcast to local WebSockets
```

### 12.4 WebSocket Connection and Snapshot Delivery
```
[Client TCP Handshake]
        |
        v
Authenticate JWT cookie & validate Origin
        |
        v
Create lease: presenceService.createLease(userId, connId)
        |
        +-----------------------+
        |                       |
 transition === true     transition === false
        |                       |
 Publish presence.online         | (skip publish)
        |                       |
        +-----------+-----------+
                    |
                    v
Query presenceService.getOnlineSnapshot()
                    |
        +-----------+-----------+
        |                       |
isTruncated === false   isTruncated === true
        |                       |
Send "online_users" frame   Send "error" (INTERNAL_ERROR) frame
(Users array)           (Socket remains OPEN)
```

### 12.5 Application Shutdown Orchestration
```
[SIGTERM / SIGINT Signal]
        |
        v
Execute shutdown() in backend/src/index.js
        |
        v
Start 10-second unref'd watchdog timer
        |
        v
1. Close HTTP server (server.close())
        |
        v
2. Close WebSocket gateway (gateway.closeGateway())
   - Send code 1001 to active sockets
   - Unbind upgrade listener
        |
        v
3. Stop PresenceSweeper (presenceSweeper.stop())
   - Clear interval
   - Wait for in-flight Redis Lua operations to settle
        |
        v
4. Close Pub/Sub subscriber (pubsub.close())
   - Dedicated subscriber unsubscribes & quits
        |
        v
5. Close PostgreSQL pool (pool.end())
        |
        v
6. Close Redis publisher client (redis.quit())
        |
        v
Clear watchdog & exit process (signal === 'STARTUP_FAILURE' ? 1 : 0)
```
