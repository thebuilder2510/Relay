# TASK-013: Typing Events and Membership Cache Learning Record

## 1. Task outcome
- **Goal:** Implement fire-and-forget direct and group typing indicators, per-user/target and per-user/group rate limiting, bounded process-local LRU membership cache, decoupled post-commit invalidation, serialized subscription restoration with connection-generation guards, and Option A listener lifecycle management using standard `ioredis` subscription acknowledgement contracts.
- **Final status:** Passed verification (ready for developer review)
- **Related specifications:** `tasks/TASK_013_TYPING_AND_MEMBERSHIP_CACHE.md`, `WEBSOCKET_SPEC.md`, `API_SPEC.md`, `ARCHITECTURE.md`, `DATABASE.md`, `PROJECT_SPEC.md`

---

## 2. Concepts learned

### 1. Fire-and-Forget Ephemeral Typing Semantics with Zero Success ACKs
- **Explanation:** Unlike persistent message frames (`send_message`, `send_group_message`), typing indicators (`typing`, `stop_typing`, `group_typing`, `group_stop_typing`) represent transient, ephemeral UI state.
  1. **Zero Success ACKs:** Upon valid ingestion, the gateway returns **no confirmation frame whatsoever** to the initiating sender. Successful events are silent.
  2. **Failure Frames Only:** If an inbound typing event violates schema validation, targets an invalid/non-existent recipient, exceeds rate limits, or fails group membership checks, the gateway emits a standard error frame (`{ type: "error", requestId, payload: { code, message } }`) exclusively to the caller.
  3. **No Database Persistence:** Typing indicators are never written to PostgreSQL. They are dispatched directly over Redis Pub/Sub to recipient connection managers.
- **Where Relay uses it:** In `backend/src/ws/gateway.js` (`handleDirectTyping`, `handleGroupTyping`).
- **Why this approach was chosen:** Returning ACKs for transient events occurring up to 5 times per second would unnecessarily double WebSocket transport volume and client message processing overhead without providing any application value.

### 2. Granular Per-User/Target and Per-User/Group Rate Limiting
- **Explanation:** To protect against abuse, typing events are constrained by a strict rate limit of **5 requests per 1-second window**.
  - Direct typing key format: `relay:ratelimit:typing:user:${userId}:target:${to}`
  - Group typing key format: `relay:ratelimit:typing:user:${userId}:group:${groupId}`
  - **Early Evaluation:** Rate limits are checked and consumed **before** initiating database queries, cache checks, or user existence verification.
- **Where Relay uses it:** In `backend/src/ws/gateway.js` using `consumeRateLimit({ windowSeconds: 1, maxRequests: 5 })`.
- **Why this approach was chosen:** Scoping rate limits per target/group prevents a high typing rate in one conversation from throttling communication in another. Evaluating rate limits prior to database lookups protects PostgreSQL from connection and query exhaustion during spam attempts.

### 3. Bounded Process-Local LRU Membership Cache
- **Explanation:** In high-frequency group typing bursts, querying PostgreSQL for group membership on every keystroke introduces severe database query amplification. A process-local LRU membership cache caches the set of active member user IDs for each group:
  - Default TTL: 30 seconds (`MEMBERSHIP_CACHE_TTL_MS=30000`).
  - Max entries: 10,000 groups (`MEMBERSHIP_CACHE_MAX_ENTRIES=10000`).
  - **True LRU Eviction:** Implemented via JavaScript `Map`. Because `Map` preserves insertion order, calling `cache.delete(key)` and `cache.set(key, value)` upon every `get()` repositions the entry to the end of the map. When the map size exceeds `maxEntries`, the oldest item (`map.keys().next().value`) is deleted in $O(1)$ time.
- **Where Relay uses it:** In `backend/src/modules/groups/membershipCache.js` (`createMembershipCache`).
- **Why this approach was chosen:** Process-local caching eliminates inter-process network hops for transient checks. The 30s TTL and bounded size guarantee predictable memory usage ($\approx 10\text{k entries} \times 1\text{KB} \approx 10\text{MB}$) without unbounded heap growth.

### 4. Expiration-Aware Invariants (`has()` vs `isExpired()`)
- **Explanation:** A common bug in custom TTL caches is an implementation of `has(key)` that merely checks `map.has(key)` without verifying if `Date.now() > entry.expiresAt`. If `has()` returns true for an expired entry, calling code that checks `has()` before `get()` will observe contradictory state.
- **Where Relay uses it:** In `createMembershipCache`:
  ```javascript
  has(groupId) {
    const entry = map.get(groupId);
    if (!entry) return false;
    if (Date.now() > entry.expiresAt) {
      map.delete(groupId);
      return false;
    }
    return true;
  }
  ```
- **Why this approach was chosen:** Guarantees strict consistency: an expired entry behaves identically to an absent entry across all public API methods.

### 5. Authoritative PostgreSQL Row Locking vs. Ephemeral Typing Cache Separation
- **Explanation:** The membership cache is strictly authorized **only for group typing events**. Under no circumstances is the membership cache used for message sending, message history, member additions/removals, or administrative actions.
  - Message sending authoritatively begins a database transaction and executes `SELECT id, name FROM groups WHERE id = $groupId FOR UPDATE`.
  - Even if the membership cache is completely empty or corrupted, message sending succeeds if the caller is an active member in PostgreSQL.
  - Even if the cache incorrectly contains a removed user, message sending is rejected by the authoritative database check with `403 FORBIDDEN`.
- **Where Relay uses it:** Demonstrated in `backend/src/modules/groups/service.js` (`sendGroupMessage`) and verified in Check 20 of `backend/scripts/smoke.js`.
- **Why this approach was chosen:** Upholds strict security and transaction isolation invariants for durable persistence while allowing high-throughput transient features to benefit from bounded local caching.

### 6. Standard `ioredis` Subscription Promise Acknowledgement vs. Prototype Monkey-Patching
- **Explanation:**
  - *Rejection of Monkey-Patching:* An earlier draft attempted to monkey-patch `ioredis` private internals (`SubscriptionSet.prototype.add` and `client.condition.subscriber`) in `backend/src/config/redis.js` to dispatch custom `'subscribe'` events. This was rejected because it mutated global prototypes across all Redis clients, relied on undocumented private implementation details, and touched an unapproved configuration file.
  - *Standard `ioredis` Subscription Contract:* In `ioredis`, invoking `await subscriber.subscribe(CHANNEL_MESSAGES, CHANNEL_MEMBERSHIP)` sends the RESP command to the Redis server and returns a Promise. This Promise does **not** resolve when buffered locally; it resolves **only when the Redis server responds over the wire** with the subscription confirmations for all requested channels (handled by `fillSubCommand` in `ioredis/built/DataHandler.js`). If the socket disconnects or Redis fails to acknowledge, the Promise rejects.
  - *Subscription Tracking:* `activeSubscriptions` is maintained strictly through this contract:
    1. Set `membershipCache.setBypassed(true)` and clear `activeSubscriptions` before attempting restoration.
    2. Await `await subscriber.subscribe(CHANNEL_MESSAGES, CHANNEL_MEMBERSHIP)`.
    3. Only after the promise resolves successfully, add both channels to `activeSubscriptions`.
    4. Verify that both channels are present in `activeSubscriptions`.
    5. Verify `connectionGeneration` matches the generation that initiated the restoration and `subscriber.status === 'ready'`.
    6. Only then clear the cache and disable bypass (`membershipCache.setBypassed(false)`).
    7. On disconnect (`close`, `end`, `reconnecting`), immediately clear `activeSubscriptions` and enable cache bypass.
- **Where Relay uses it:** In `backend/src/ws/pubsub.js` (`restoreSubscriptions`, `onDisconnected`).
- **Why this approach was chosen:** Eliminates private internal monkey-patching, keeps `backend/src/config/redis.js` clean and unmodified, and adheres to standard, supported `ioredis` lifecycle semantics.

### 7. Option A Named Listener Lifecycle Management
- **Explanation:** Registering anonymous closures (`subscriber.on('close', () => onDisconnected('close'))`) prevents subsequent removal because `subscriber.removeListener('close', onDisconnected)` cannot match an anonymous wrapper. Repeating startup attempts would accumulate orphan listeners on the Redis client and trigger Node.js `MaxListenersExceededWarning`.
- **Where Relay uses it:** In `backend/src/ws/pubsub.js`:
  ```javascript
  const onCloseHandler = () => onDisconnected('close');
  const onEndHandler = () => onDisconnected('end');
  const onReconnectingHandler = () => onDisconnected('reconnecting');
  const onReadyHandler = () => ...;
  // Attached and detached using identical function references:
  subscriber.on('close', onCloseHandler);
  subscriber.removeListener('close', onCloseHandler);
  ```
- **Why this approach was chosen:** Ensures 100% clean listener registration and removal without listener leaks across reconnection and restart cycles.

### 8. Connection-Generation Counter & Serialized Subscription Restoration
- **Explanation:** In asynchronous reconnect loops, a `ready` event triggers subscription restoration. If the connection drops while `restoreSubscriptions` is in-flight, a newly emitted disconnect must invalidate that restoration attempt. Otherwise, the late-resolving async restoration would re-enable cache reads on a dead or stale connection.
  - A monotonic `connectionGeneration` counter is incremented on every disconnect (`onDisconnected`) and shutdown (`close`).
  - `restoreSubscriptions` captures the current generation at entry and verifies that `connectionGeneration === gen && subscriber.status === 'ready'` before disabling cache bypass.
  - If a disconnect occurs while `subscriber.subscribe()` is on the wire, the disconnect increments `connectionGeneration`. When `subscribe()` resolves, the generation mismatch check fails, keeping the cache bypassed and clearing `activeSubscriptions`.
  - An internal promise chain (`restorePromise`) strictly serializes consecutive restoration attempts.
- **Where Relay uses it:** In `backend/src/ws/pubsub.js`.
- **Why this approach was chosen:** Prevents race conditions during erratic network flaps and guarantees cache reads are never enabled on a stale connection generation.

### 9. Shared In-Flight Promises for Genuine Lifecycle Idempotency
- **Explanation:** When concurrent callers invoke `start()` or `close()`, naive boolean flags (`if (isStarting) return;`) cause secondary callers to return immediately before the primary operation has actually finished.
  - `pubsub.start()` returns `startPromise` so concurrent callers await the same startup process.
  - `pubsub.close()` and `gateway.closeWebSocketGateway()` return shared `closePromise` instances so all concurrent callers await completion before proceeding.
- **Where Relay uses it:** In `backend/src/ws/pubsub.js` and `backend/src/ws/gateway.js`.
- **Why this approach was chosen:** Eliminates lifecycle race conditions during graceful shutdown and multi-caller teardown.

### 10. Post-Commit Cache Invalidation with Failure Isolation
- **Explanation:** When a group membership mutation occurs (`addMember`, `removeMember`, `updateMemberRole`, `deleteGroup`):
  1. The database transaction completes and commits durably.
  2. Local membership cache entry is evicted (`membershipCache.delete(groupId)`).
  3. A message is published to `relay:pubsub:membership` (`{ groupId }`) to evict caches across other gateway nodes.
  4. **Failure Isolation:** If Redis publication throws (e.g. broker unreachable), the error is caught and logged via Pino. The HTTP mutation response returns `200/204` successfully without throwing a 500 error.
- **Where Relay uses it:** In `backend/src/modules/groups/service.js`.
- **Why this approach was chosen:** Database transactions must not be coupled to the availability of transient Pub/Sub. The local cache is already evicted, and other nodes will automatically evict the stale record when their local 30-second TTL expires.

### 11. Composition Root and Dependency Injection
- **Explanation:** Creating default module singletons inside service or gateway modules leads to multiple divergent cache instances (e.g. Gateway uses Cache A; HTTP mutations invalidate Cache B).
- **Where Relay uses it:** In `backend/src/bootstrap.js` (`configureApp`):
  - Exactly one `membershipCache` is instantiated.
  - The identical instance is injected into `pubsub`, `groupsService`, `gateway`, and attached to Express `app.set('membershipCache', membershipCache)`.
  - `backend/src/index.js` and `backend/scripts/smoke.js` call the exact same `configureApp` root.
- **Why this approach was chosen:** Guarantees absolute instance parity across HTTP handlers, WebSocket gateways, and automated verification harnesses.

---

## 3. Architecture and execution flow

### Direct Typing Event Flow
```
[Client (Alice)]                  [Gateway Instance 1]                 [Redis Pub/Sub]                 [Client (Bob)]
      │                                    │                                  │                              │
      │── typing { to: Bob } ─────────────>│                                  │                              │
      │   (requestId: UUID)                │── check rate limit ─────────────>│                              │
      │                                    │   (relay:ratelimit:typing:...)   │                              │
      │                                    │── check recipient exists ───────>│ (usersService)               │
      │                                    │── publishDirectTyping ──────────>│                              │
      │                                    │   (channel: relay:pubsub:msgs)   │                              │
      │                                    │                                  │── dispatch typing event ────>│
      │                                    │                                  │   (payload: { userId: Alice }│
      │                                    │                                  │                              │
      │   (ZERO success ACK returned)      │                                  │                              │
```

### Group Typing Event Flow with LRU Membership Cache
```
[Client (Alice)]                  [Gateway Instance 1]                [LRU Cache]      [PostgreSQL]        [Redis Pub/Sub]
      │                                    │                               │                 │                    │
      │── group_typing { groupId } ───────>│                               │                 │                    │
      │   (requestId: UUID)                │── check rate limit ───────────┼─────────────────┼───────────────────>│
      │                                    │   (relay:ratelimit:typing:...)│                 │                    │
      │                                    │── check cache bypassed? ─────>│                 │                    │
      │                                    │── get(groupId) ──────────────>│                 │                    │
      │                                    │   (hit: Set<userIds>)         │                 │                    │
      │                                    │                               │                 │                    │
      │                                    │   [If miss / bypassed]:       │                 │                    │
      │                                    │── getGroupMemberUserIds ──────┼────────────────>│                    │
      │                                    │<── return Set<userIds> ───────┼─────────────────│                    │
      │                                    │── set(groupId, Set) ─────────>│                 │                    │
      │                                    │                               │                 │                    │
      │                                    │── verify Alice in Set         │                 │                    │
      │                                    │── filter recipients != Alice  │                 │                    │
      │                                    │── publishGroupTyping ─────────┼─────────────────┼───────────────────>│
      │                                    │                               │                 │   (relay:pubsub:   │
      │   (ZERO success ACK returned)      │                               │                 │    messages)       │
```

### Post-Commit Invalidation & Multi-Node Eviction
```
[Admin Client]              [HTTP API / Controller]             [Groups Service]            [PostgreSQL]        [LRU Cache]    [Redis Pub/Sub]
      │                                │                               │                         │                   │               │
      │── DELETE /api/v1/groups/:id/──>│                               │                         │                   │               │
      │   members/:userId              │── removeMember(groupId, ...) ─>│                         │                   │               │
      │                                │                               │── BEGIN & lock parent ─>│                   │               │
      │                                │                               │── DELETE group_member ─>│                   │               │
      │                                │                               │── COMMIT ──────────────>│                   │               │
      │                                │                               │                         │                   │               │
      │                                │                               │── Evict local entry ───────────────────────>│ (delete)      │
      │                                │                               │── Publish invalidation ────────────────────────────────────>│
      │                                │                               │   ({ groupId })                                             │ (relay:pubsub:
      │                                │<── 204 No Content ────────────│                                                             │  membership)
      │<── 204 No Content ─────────────│                               │                                                             │
      │                                                                                                                              │
      │                                                     [Gateway Instance 2 (Remote Node)]                                       │
      │                                                                    │                                                         │
      │                                                                    │<── onMessage (relay:pubsub:membership) ─────────────────│
      │                                                                    │── membershipCache.delete(groupId) ─────────────────────>│
```

---

## 4. Implementation decisions and trade-offs

1. **In-Memory Map LRU vs External Redis Cache:**
   - *Decision:* Group membership for typing is cached process-locally in memory via an LRU `Map`, bounded by 10,000 entries and a 30-second TTL.
   - *Trade-off:* Memory usage is bounded to approximately 10MB per process. Process-local caching avoids an extra Redis roundtrip on every typing event. Invalidation is distributed via `relay:pubsub:membership`.
2. **Standard `ioredis` Subscription Promise Acknowledgment:**
   - *Decision:* Rely strictly on standard `await subscriber.subscribe(CHANNEL_MESSAGES, CHANNEL_MEMBERSHIP)` resolution rather than hooking private `SubscriptionSet` prototypes.
   - *Trade-off:* Avoids brittle private internal dependencies and leaves `backend/src/config/redis.js` completely unmodified. `ioredis` guarantees the command promise resolves only upon receiving the Redis server wire reply.
3. **Early Rate-Limit Consumption:**
   - *Decision:* Consume the 5 req/1s rate limit token before running recipient user queries or group membership checks.
   - *Trade-off:* An invalid request (e.g., to a non-existent user) consumes a rate limit token. This protects the backend from abusive validation queries and prevents DoS attacks against PostgreSQL.
4. **Post-Commit Invalidation Error Isolation:**
   - *Decision:* Wrap the Pub/Sub invalidation call in a `try/catch` inside `groupsService` post-commit.
   - *Trade-off:* If Redis fails at the exact moment of a membership change, remote nodes might serve stale membership data for up to 30 seconds (until the local TTL expires). However, the HTTP database mutation succeeds reliably, and message delivery remains 100% secure because message authorization checks PostgreSQL row locks directly.
5. **Shared Composition Root (`bootstrap.js`):**
   - *Decision:* Extracted `configureApp()` into `backend/src/bootstrap.js`, used identically by `index.js` and `smoke.js`.
   - *Trade-off:* Avoids code duplication and guarantees that test harnesses run on the exact same dependency wiring as production.

---

## 5. Problems encountered and solutions

1. **Rejection of ioredis Prototype Monkey-Patching:**
   - *Symptom:* An initial implementation patched `SubscriptionSet.prototype.add` and `client.condition.subscriber` in `backend/src/config/redis.js` to dispatch artificial `'subscribe'` events.
   - *Root Cause:* `ioredis` does not emit public `'subscribe'` events on command receipt, leading to an attempt to polyfill it. However, monkey-patching mutated global prototypes across all Redis clients and relied on private internal classes.
   - *Fix:* Reverted `backend/src/config/redis.js` to its clean baseline. Updated `restoreSubscriptions` in `pubsub.js` to use standard `await subscriber.subscribe(CHANNEL_MESSAGES, CHANNEL_MEMBERSHIP)` resolution to populate `activeSubscriptions`, guarded by generation checks and connection status.
2. **Post-Commit Invalidation Failing HTTP Mutations:**
   - *Symptom:* Section 16 Check 8 failed with HTTP 500 when Redis Pub/Sub publication was intentionally rejected.
   - *Root Cause:* `pubsub.publishMembershipInvalidated` threw directly into the service method's outer try/catch block, rolling up into an unhandled HTTP exception.
   - *Fix:* Wrapped post-commit invalidation publishing in a safe `try / catch` block that logs the error via Pino without altering the already-committed transaction outcome.
3. **Unhandled Rejection during Startup Cancellation:**
   - *Symptom:* In Check 14, unhandled promise rejections occurred when testing immediate startup closure against a disconnected port.
   - *Root Cause:* Calling `stallPubSub.start()` without immediately chaining `.catch()` allowed the rejection to surface asynchronously before the assertion caught it.
   - *Fix:* Attached `.catch()` handlers directly to startup test promises in `smoke.js`.
4. **WebSocket Envelope and Payload Schema Requirements:**
   - *Symptom:* Inbound test frames failed with `VALIDATION_ERROR: requestId must be a valid UUID` and `id must be a valid UUID`.
   - *Root Cause:* Envelope validation strictly requires `crypto.randomUUID()` for `requestId`, and group message sending strictly requires client message `id: crypto.randomUUID()`.
   - *Fix:* Updated all test frames in Section 16 of `smoke.js` to provide valid UUIDs.

---

## 6. Phase 1 verification results

All 20 Phase 1 checks in Section 16 passed cleanly as part of the cumulative smoke test runner (`npm run smoke`), alongside all previous 15 sections.

| Check | Target / Description | Actual Outcome | Status |
| :--- | :--- | :--- | :--- |
| **Check 1** | Composition root wiring & single shared cache instance | App and service reference identical cache | `Passed` |
| **Check 2** | Direct typing fan-out & zero success ACK delivery | Recipient received event; sender received 0 ACKs | `Passed` |
| **Check 3** | Direct stop_typing fan-out & zero success ACK delivery | Recipient received event; sender received 0 ACKs | `Passed` |
| **Check 4** | Direct typing validation & error frames (self-target, non-existent) | Rejected with `VALIDATION_ERROR` and `NOT_FOUND` | `Passed` |
| **Check 5** | Direct typing rate limiting (5 req / 1s window) | 6th event rejected with `RATE_LIMITED` | `Passed` |
| **Check 6** | Group typing fan-out, initiator exclusion & zero success ACK | Members received event; sender excluded & 0 ACKs | `Passed` |
| **Check 7** | Non-member group typing authorization failure | Rejected with `FORBIDDEN` | `Passed` |
| **Check 8** | Post-commit cache invalidation on HTTP membership mutation | 200 OK returned; local cache evicted on DB commit | `Passed` |
| **Check 9** | Multi-instance cache invalidation via `relay:pubsub:membership` | Instance 2 cache evicted via Pub/Sub message | `Passed` |
| **Check 10** | LRU capacity bound and access-order eviction ($O(1)$) | Cache size capped at 2; least-recently-used evicted | `Passed` |
| **Check 11** | Bounded TTL expiration & expiration-aware `has()` | Expired items report `has() === false` and `get() === null` | `Passed` |
| **Check 12** | Option A listener registration & zero listener accumulation | Stable named references; 0 listener accumulation | `Passed` |
| **Check 13** | Concurrent gateway shutdown idempotency (`closePromise`) | Identical shared close promise returned | `Passed` |
| **Check 14** | Startup cancellation & cleanup while waiting for readiness | Rejected cleanly, listeners detached, cache bypassed | `Passed` |
| **Check 15** | Startup handling with subscriber already in `ready` state | Resolves immediately without unnecessary timeout | `Passed` |
| **Check 16** | Explicit dual-channel confirmation (`messages` & `membership`) | Bypass only lifted when BOTH channels confirmed | `Passed` |
| **Check 17** | Subscription confirmation, failure handling & in-flight disconnect guard | Scenarios A, B, and C verified; stale completion prevented | `Passed` |
| **Check 18** | Reconnection restoration failure & recovery | Cache bypass enabled on drop; restored on reconnect | `Passed` |
| **Check 19** | Gateway upgrade listener lifecycle isolation | Secondary gateway closure does not affect primary | `Passed` |
| **Check 20** | Authoritative PostgreSQL group message sending vs cache | PostgreSQL row lock authoritative; cache bypassed | `Passed` |
| **Cumulative** | Complete smoke test suite (`npm run smoke`) | **All 16 sections passed cleanly** | `Passed` |

---

## 7. Unresolved points, limitations, and future improvements

- **Group Typing Debouncing:** Relay V1 leaves client typing debouncing (e.g. stopping typing 2.5s after the last keystroke) to the client application, while server-side rate limiting enforces safety.
- **Persistence Exclusions:** In accordance with Relay V1 specifications, typing indicators are never stored in PostgreSQL or returned in REST message history.
- **Transient Redis Partitions:** In the event of an extended Redis partition, cache invalidations could be delayed across nodes up to the 30-second TTL bound. Message authorizations remain strictly secure because they use PostgreSQL row locks.

---

## 8. Final reflection

TASK-013 completes the real-time interaction layer for Relay V1. By combining fire-and-forget WebSocket events, fine-grained per-target rate limiting, a bounded process-local LRU cache, and dual-channel Redis Pub/Sub invalidation, Relay achieves high-performance typing indicators without risking database exhaustion. Using the standard `ioredis` subscription acknowledgement promise avoids brittle monkey-patching of third-party internals, ensuring reliable and maintainable subscription lifecycle tracking across connection, disconnection, and reconnection cycles.
