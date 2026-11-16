# TASK-015: Redis Presence Leases, Atomic Operations and WebSocket Lifecycle Learning Record

## 1. Task Outcome
- **Goal:** Implement a Redis-backed presence management system for Relay V1 capable of managing multiple active WebSocket connections per user, maintaining connection leases, handling connection expiry, preventing ownership conflicts, maintaining the `active_users` global index, ensuring atomic execution through pure Redis Lua scripts, serializing per-connection Redis operations without `Promise.race`, integrating with the WebSocket gateway lifecycle via local termination deadlines and native ping/pong heartbeats, and providing the foundational `sweepUser` operation for expired connection cleanup.
- **Final Status:** Implementation complete and verified (awaiting developer acceptance)
- **Related Specifications:** `Tasks/`TASK_015_REDIS_PRESENCE_LEASES_AND_WEBSOCKET_LIFECYCLE.md``, `WEBSOCKET_SPEC.md`, `ARCHITECTURE.md`, `PROJECT_SPEC.md`, `TEST.md`, `AGENTS.md`

---

## 2. Concepts Learned

### 1. Redis Sorted Sets as Expiring Connection Leases
- **Explanation:** In Redis, Sorted Sets (`ZSET`) do not support individual per-member TTLs. However, using Unix epoch millisecond timestamps as sorted-set scores enables members to function as explicit expiring leases. A connection lease is valid if its score exceeds the current Redis server time (`score > nowMs`) and expired if `score <= nowMs`.
  Querying `ZCOUNT key (nowMs +inf` instantly determines the number of valid connections for a user without inspecting individual members. When expired members accumulate, atomic cleanup commands (`ZREMRANGEBYSCORE key -inf nowMs`) prune expired records deterministically.
- **Where Relay Uses It:** In `backend/src/modules/presence/lua/createLease.lua`, `refreshLease.lua`, `removeLease.lua`, and `sweepUser.lua`, maintaining the per-user connection set `relay:presence:user:<userId>:connections`.
- **Why This Approach Was Chosen:** Allows a single user to maintain multiple concurrent devices/tabs while maintaining a single, queryable presence state in Redis.

---

### 2. Redis TIME Authority vs. Monotonic Local Clock
- **Explanation:** In distributed systems, relying on host application wall-clock timestamps (`Date.now()`) leads to clock skew issues, false expirations, and subtle race conditions across cluster nodes. In Relay V1, Redis `TIME` (`redis.call('TIME')`) is the single authoritative source of truth for all Redis lease expiry calculations and sorted-set scoring.
  Conversely, local in-process connection deadlines (such as detecting whether a connection failed to send a Pong within 60 seconds) must not rely on wall-clock time that could be adjusted by NTP or leap seconds. For in-process elapsed time, Node.js `performance.now()` provides a strictly monotonic clock that only moves forward.
- **Where Relay Uses It:** Pure Redis `TIME` inside all Lua scripts; `performance.now()` inside `backend/src/ws/gateway.js` for monotonic ingress fencing and local termination timers.
- **Why This Approach Was Chosen:** Strictly decouples cluster-wide lease expiry consistency in Redis from local process-level event loop scheduling and deadline enforcement.

---

### 3. Atomic Lua Scripting and Precondition Fencing
- **Explanation:** Multi-step Redis operations (checking ownership, inspecting existing scores, pruning expired entries, writing new leases, and reconciling global indices) cannot be safely executed via separate sequential commands from Node.js, because concurrent connection handshakes, heartbeats, or socket terminations could interleave and corrupt state.
  Redis executes Lua scripts atomically in a single-threaded execution context without interleaving. Precondition checks (such as verifying companion key ownership or asserting `activeScore <= nowMs` in `sweepUser`) abort early if preconditions are violated, guaranteeing that no partial writes or state corruptions occur.
- **Where Relay Uses It:** In `createLease.lua`, `refreshLease.lua`, `removeLease.lua`, and `sweepUser.lua`.
- **Why This Approach Was Chosen:** Guarantees transactional atomicity and isolation across all presence mutations without needing distributed locks or external two-phase commit coordinators.

---

### 4. Connection Companion Keys and Cross-User Ownership Protection
- **Explanation:** When a connection ID is generated, a companion key `relay:presence:connection:<connectionId>` stores the owning `userId` with an expiration TTL equal to the lease duration plus a safety buffer (`75s + 15s = 90s`).
  Before any operation modifies or removes a connection or its companion key, it reads `redis.call('GET', connKey)`. If the companion key exists and belongs to a different user, the operation terminates immediately with status `'OWNERSHIP_CONFLICT'` and performs zero mutations (`opPerf = 0`). Furthermore, when removing expired connections or sweeping, companion keys are deleted only if they are confirmed to belong to the user being processed.
- **Lease Duration vs. Companion Key TTL Rationale:**
  - *Logical Lease Duration (75s):* Enforced via member scores in `userConnsKey` (`relay:presence:user:<userId>:connections`) using Redis `TIME` (`nowMs + 75000`). Online presence is computed strictly from valid leases in `userConnsKey` (`score > nowMs`).
  - *Companion Key TTL (90s):* Set to `PRESENCE_LEASE_TTL_SECONDS + PRESENCE_COMPANION_SAFETY_BUFFER_SECONDS` (`75s + 15s = 90s`).
  - *Technical Necessity:* In distributed lease management, ownership tombstones/companion keys must strictly outlive the leased resource (`TTL_companion (90s) > TTL_lease (75s) > Deadline_local (60s)`). If the companion key expired at 75 seconds identically to the lease, sub-second clock jitter, network latency, or passive key eviction delays could cause the companion key to expire *before* or *simultaneously with* the sorted set member. A concurrent `removeLease` or `refreshLease` would then find `GET connKey` returning `nil`, losing ownership provenance.
  - *Fencing & Safety Preservation:* Target-lease fencing relies on the member score in `userConnsKey`, not the companion key. The 90s companion TTL does not extend the logical lease, nor does it keep the user online, because online status queries never consult companion keys. Furthermore, `removeLease` actively deletes the companion key (`DEL connKey`) upon socket close or termination, meaning the 90s TTL serves only as an ungraceful crash fallback.
- **Where Relay Uses It:** In `createLease.lua`, `refreshLease.lua`, `removeLease.lua`, and `sweepUser.lua`.
- **Why This Approach Was Chosen:** Prevents malicious or colliding connection IDs from extending or destroying another user's presence leases, while guaranteeing that ownership validation remains intact throughout the full lifecycle of the lease and its cleanup window.

---

### 5. Discovery Index Convergence (`active_users`)
- **Explanation:** `relay:presence:active_users` is a global sorted set designed for efficient discovery and sweeping by background cleanup jobs without expensive `SCAN` or `KEYS` queries (such as a periodic background sweeper runner that may be scheduled in future work). Its score represents the maximum expiry timestamp across the user's valid connections.
  Because network failures, reconnect races, or manual administrative actions could cause `active_users` to become desynchronized from the authoritative `userConnsKey`, every presence operation (`createLease`, `refreshLease`, `removeLease`, and `sweepUser`) enforces index convergence. Whenever an operation inspects `userConnsKey` and finds valid connections, it reconciles `active_users` to `maxValid` (repairing missing entries or correcting stale future scores downwards), even in missing-target branches.
- **Where Relay Uses It:** In all 4 Lua scripts.
- **Why This Approach Was Chosen:** Ensures the global acceleration index converges to the true state of `userConnsKey` during every presence touchpoint.

---

### 6. Per-Connection Promise Serialization Without `Promise.race`
- **Explanation:** Wrapping Redis network commands in `Promise.race()` with a client-side timeout does **not** cancel or abort the underlying Redis command. If a client timeout promise rejects while the Redis command is already in flight, the promise chain advances to subsequent steps (such as `removeLease`), but the delayed `refreshLease` may execute later in Redis, resurrecting an expired lease after cleanup.
  Correct per-connection serialization chains all presence operations onto `ws._leaseOpPromise`. Each operation waits for the actual settlement (fulfillment or rejection) of the prior Redis network command before dispatching the next. Ingress fencing drops queued operations if `ws._lifecycleState !== 'ACTIVE'`.
- **Where Relay Uses It:** In `backend/src/ws/gateway.js` (`enqueueLeaseOp` and socket termination handler).
- **Why This Approach Was Chosen:** Prevents out-of-order execution and race conditions between heartbeat refreshes and socket cleanup.

---

### 7. Dual-Window Termination and Fallback Cleanup
- **Explanation:** To ensure that dead sockets do not leave orphan leases in Redis indefinitely:
  1. The local gateway enforces a 60-second termination deadline (`PRESENCE_TERMINATION_DEADLINE_MS = 60000`) based on `performance.now()`.
  2. Redis leases are configured with a 75-second TTL (`PRESENCE_LEASE_TTL_SECONDS = 75`).
  3. Sockets sending pongs after 60 seconds are rejected by ingress fencing and terminated immediately.
  4. Best-effort active cleanup (`removeLease`) is dispatched upon socket closure.
  5. If an ungraceful crash or network freeze prevents `removeLease` from running, the Redis 75-second lease expiry ensures the lease expires naturally, and the background sweeper (`sweepUser`) cleans up residual state.
- **Where Relay Uses It:** In `backend/src/ws/gateway.js` and `backend/src/modules/presence/constants.js`.
- **Why This Approach Was Chosen:** Provides multi-layered defense against stale online indicators under crashes, network partitions, and stalled event loops.

---

## 3. Acknowledged Limitations

### Limitation 1: Unresolved In-Flight Redis Commands Under Silent Network Black Holes
1. **Description:** If a network partition or TCP black hole occurs after a command has been dispatched to Redis, the underlying TCP socket may stall until OS-level keepalives or TCP timeouts fire.
2. **Root Cause:** Standard TCP sockets without kernel-level socket timeout overrides can remain blocked waiting for an ACK during a silent interface drop.
3. **Potential Impact:** `ws._leaseOpPromise` remains unsettled for the duration of the TCP hang, delaying the subsequent dispatch of `removeLease`.
4. **Current Mitigation:** The local socket transitions synchronously to `TERMINATING` locally, tears down its native `ws` connection, drops subsequent pings/pongs, and relies on the 75-second Redis lease expiry and 90-second companion TTL as the ultimate cleanup mechanism.
5. **Possible Future Improvement:** Configure aggressive TCP keepalive probes (`TCP_KEEPIDLE`, `TCP_KEEPINTVL`, `TCP_KEEPCNT`) on the Node.js Redis client socket.

---

### Limitation 2: Client-Side Timeout Inability to Cancel Server-Side Redis Commands
1. **Description:** Rejecting a client-side JavaScript promise via an application timeout cannot abort a Redis command that has already arrived in the Redis server execution buffer.
2. **Root Cause:** The Redis protocol (RESP) is request-response over a single duplex stream; clients cannot send a "cancel command" for a previously dispatched command.
3. **Potential Impact:** A late-executing command could theoretically commit in Redis after the client believed it timed out.
4. **Current Mitigation:** Strict per-connection promise chaining without `Promise.race` ensures subsequent operations (like `removeLease`) are dispatched only after earlier operations have genuinely settled on the wire.
5. **Possible Future Improvement:** Introduce monotonic transaction fencing tokens or generation numbers stored in the companion key.

---

### Limitation 3: Event Loop Scheduling Delays Under High CPU Load
1. **Description:** If the Node.js main event loop experiences heavy CPU contention or blocking operations, timer callbacks (`setTimeout`) may fire later than their scheduled time.
2. **Root Cause:** Node.js executes timers on the libuv event loop; execution delays occur if preceding macrotasks or microtasks saturate the thread.
3. **Potential Impact:** A 60-second deadline timer might fire at 65 or 70 seconds under extreme CPU saturation.
4. **Current Mitigation:** The 15-second safety buffer between the 60-second local termination deadline and the 75-second Redis lease expiry provides ample tolerance for event loop lag under nominal operating conditions.
5. **Possible Future Improvement:** Offload CPU-heavy tasks to worker threads to keep the main I/O event loop latency low.

---

### Limitation 4: Absence of Hard Real-Time Presence Guarantees
1. **Description:** Relay V1 does not offer microsecond-level hard real-time presence guarantees across distributed instances.
2. **Root Cause:** Distributed clock differences, network jitter, variable garbage collection pauses, and Redis polling intervals mean presence reflects near-real-time state.
3. **Potential Impact:** An unexpected server termination may leave a user marked as online for up to 75 seconds until the lease expires and the sweeper runs.
4. **Current Mitigation:** Documented and accepted V1 architectural trade-off; presence is an eventual-consistency indicator supported by the `sweepUser` cleanup operation and potential future scheduled background sweeping tasks.
5. **Possible Future Improvement:** Implement cluster-wide heartbeats with dedicated gossip protocols.

---

### Limitation 5: Local Testing Environment Without Fault-Injection Proxies (Toxiproxy)
1. **Description:** Verification in Phase 1 relies on unit-level socket drops, client shutdowns, and simulated error returns rather than kernel-level TCP half-open fault injection.
2. **Root Cause:** Dedicated fault-injection proxy tooling (like Toxiproxy) is not part of the standard lightweight local development environment.
3. **Potential Impact:** Kernel TCP half-open edge cases (where an OS holds a socket open indefinitely while the remote interface vanished) are tested logically via timeouts rather than kernel-level packet drops.
4. **Current Mitigation:** Thorough verification of timeout handlers, deadline timers, ingress fencing, and Redis offline failure modes in `smoke.js`.
5. **Possible Future Improvement:** Add Toxiproxy containers to CI/CD pipelines for chaos engineering testing in Phase 2.

---

## 4. Problems Encountered During TASK-015 and Their Solutions

### Issue 1: Missing Companion Key Deletion on Expired Target Removal
- **Problem:** When `removeLease` was called for a target connection that was missing or expired (`tonumber(connScore) <= nowMs`), the companion key was not being deleted even if it was owned by the requesting `userId`.
- **Context:** Section 4.3 and 6.3 in design revisions v14–v16; `removeLease.lua`.
- **Root Cause:** The condition `if not connScore and existingOwner == userId` checked only for `not connScore`, inadvertently omitting the case where `connScore` existed in `userConnsKey` but had already expired (`tonumber(connScore) <= nowMs`).
- **Investigation:** Identified during the final pre-implementation design audit.
- **Solution:** Updated the condition in `removeLease.lua` to:
  ```lua
  if (not connScore or tonumber(connScore) <= nowMs) and existingOwner == userId then
    redis.call('DEL', connKey)
    opPerf = 1
  end
  ```
- **Technical Reasoning:** When a connection is removed, any companion key owned by that user for that connection ID must be purged, preventing orphaned companion keys from lingering until TTL expiration.
- **Verification:** Verified by Check 8 in Section 18 of `backend/scripts/smoke.js`.
- **Learning:** Multi-branch conditional logic in Lua must explicitly account for both missing (`nil`) and expired (`score <= now`) states.

---

### Issue 2: Incomplete Index Convergence in `refreshLease` Missing-Target Branch
- **Problem:** When `refreshLease` was invoked with a nonexistent connection ID while the user had other valid connections, the script returned `userOnline = 1` but failed to reconcile `active_users`.
- **Context:** Design review v14 investigation; `refreshLease.lua`.
- **Root Cause:** The missing-lease branch early-exited without calculating `maxValid` or calling `ZADD activeUsersKey maxValid userId`.
- **Investigation:** Discovered during an architectural review of index invariants. If `active_users` was desynchronized (e.g. entry deleted or stale), calling `refreshLease` would leave the index uncorrected.
- **Solution:** Added logic in the missing-target branch to query `ZRANGEBYSCORE userConnsKey (nowMs +inf`, compute `maxValid`, and execute `redis.call('ZADD', activeUsersKey, maxValid, userId)`.
- **Technical Reasoning:** Every presence operation that inspects `userConnsKey` and confirms the presence of valid leases must reconcile the discovery index to ensure system-wide convergence.
- **Verification:** Validated by Scenarios 7.2.10 and 7.2.11 in `backend/scripts/smoke.js`.
- **Learning:** Discovery caches and acceleration indices must converge opportunistically whenever authoritative state is read.

---

### Issue 3: Disambiguation of `operationPerformed` Semantics
- **Problem:** Ambiguity existed over whether `operationPerformed` meant "Redis state actually changed" vs. "at least one Redis mutation command was executed".
- **Context:** Design reviews v14 and v15; return tuple contract.
- **Root Cause:** Redis `ZADD` returns `0` if the member already exists with the same score. If `operationPerformed` required state change, `ZADD` executing an idempotent reconciliation would return `0`, obscuring whether a write occurred.
- **Investigation:** Analyzed Redis command return semantics and design review requirements.
- **Solution:** Standardized the definition across all 4 Lua scripts: `1` indicates that at least one Redis mutation command (`ZADD`, `ZREM`, `DEL`, `SET`, `EXPIRE`) was executed; `0` indicates strictly read-only execution.
- **Technical Reasoning:** Distinguishes read-only paths (e.g. checking a missing lease when no connections exist) from write paths that issue mutations, regardless of whether the stored score was identical.
- **Verification:** Validated by Check 20 in Section 18 of `backend/scripts/smoke.js`.
- **Learning:** Clear metric definitions must separate "command dispatch" from "delta state mutation".

---

### Issue 4: Client-Side Timeout Race in `enqueueLeaseOp`
- **Problem:** Using `Promise.race([redisOp, timeout])` advanced the queue upon timeout while the Redis command remained in flight, violating serialization.
- **Context:** Design review v10 and v11.
- **Root Cause:** JavaScript promises cannot cancel underlying socket I/O. Advancing the promise queue while Redis is still processing causes `removeLease` to run concurrently or out of order with `refreshLease`.
- **Investigation:** Evaluated ioredis connection lifecycle and socket stream behavior.
- **Solution:** Replaced `Promise.race()` with strict promise chaining on `ws._leaseOpPromise`. The next operation is dispatched only after the previous operation promise settles.
- **Technical Reasoning:** Guarantees strict sequential ordering of per-connection Redis mutations.
- **Verification:** Validated in Check 17 and Check 18 in `backend/scripts/smoke.js`.
- **Learning:** Concurrency queues in Node.js must await actual socket settlement rather than racing artificial timers.

---

### Issue 5: Socket Termination During Payload Overflow Interfering With Close Code 1009
- **Problem:** In `smoke.js`, the test `Frame exceeding 65,536 bytes closes with code 1009` failed with abnormal closure code 1006.
- **Context:** Initial implementation of gateway lifecycle in `gateway.js`.
- **Root Cause:** In `gateway.js`, the `cleanup()` function called `terminateSocket()`, which called `ws.terminate()`. When the WebSocket library detected an oversized frame, it emitted an error and initiated a close handshake with code 1009. The error listener triggered `ws.terminate()`, killing the TCP socket before the close frame could be sent.
- **Investigation:** Traced WebSocket frame teardown and compared with prior working implementation in TASK-008.
- **Solution:** Refactored `cleanup()` to unregister the socket, clear timers, and queue `removeLease` without calling `ws.terminate()`. Reserved `ws.terminate()` strictly for deliberate server-initiated termination (e.g. heartbeat timeout).
- **Technical Reasoning:** When a socket is already closing or closed by the WebSocket protocol handler, calling `ws.terminate()` destroys the connection prematurely and disrupts standard close handshakes.
- **Verification:** Verified by TASK-008 tests and Section 18 checks in `smoke.js`.
- **Learning:** Distinguish between server-initiated forced terminations and passive socket cleanup on close.

---

### Issue 6: `signToken` Parameter Mismatch in Smoke Test Section 18
- **Problem:** Smoke test failed with `Error: User ID must be a non-empty string`.
- **Context:** Check 18 of Section 18 in `backend/scripts/smoke.js`.
- **Root Cause:** `signToken({ sub: wsGwUser.id, role: 'user' })` passed an object instead of the user ID string expected by `signToken(userId)`.
- **Investigation:** Examined `backend/src/core/utils/jwt.js`.
- **Solution:** Updated call to `signToken(wsGwUser.id)`.
- **Technical Reasoning:** Aligns with Relay's JWT utility contract.
- **Verification:** Passed verification in `smoke.js`.
- **Learning:** Verify function signatures in utility modules before composing test helpers.

---

### Issue 7: Unreachable Redis Configuration in Offline Resilience Test
- **Problem:** Check 19 failed to throw an error when testing offline Redis.
- **Context:** Check 19 of Section 18 in `backend/scripts/smoke.js`.
- **Root Cause:** `createRedisClient({ port: 9999 })` was used, but `createRedisClient` in `redis.js` defaulted to `url: env.REDIS_URL`, which took precedence in ioredis over the `port` option. The client connected to the live local Redis on 6379 instead of failing.
- **Investigation:** Inspected `backend/src/config/redis.js` options unpacking.
- **Solution:** Passed `url: 'redis://127.0.0.1:9999'` explicitly to `createRedisClient`.
- **Technical Reasoning:** Guarantees that ioredis attempts connection to the unreachable port, correctly triggering offline error handling.
- **Verification:** Check 19 passed cleanly in `smoke.js`.
- **Learning:** URL connection strings in client libraries override individual host/port configuration properties.

---

### Issue 8: Resolution of Redis Lease Duration (75s) vs Companion Key TTL (90s) Specification Discrepancy
- **Problem:** Earlier specification drafts referenced both a 75-second lease duration and a 75-second companion key TTL, whereas the implementation uses a 75-second lease duration and a 90-second companion key TTL (`75s + 15s companion safety buffer`).
- **Context:** Design review of Redis key lifetimes, `constants.js`, and Lua scripts.
- **Root Cause:** A raw 75-second companion key TTL creates an unacceptable race condition: because sorted-set members do not possess TTLs and are scored by Redis `TIME`, network latency or clock skew could cause the companion key to expire *before* the sorted-set lease member expires in Redis `TIME`. Any concurrent `removeLease` or `refreshLease` encountering this sub-second window would receive `nil` from `GET connKey`, losing ownership provenance and risking unvalidated mutations.
- **Investigation:** Analyzed distributed lease patterns and companion key lifetimes. Setting `companionTtl = leaseTtlSeconds + companionBufferSeconds` (90 seconds) guarantees `TTL_companion (90s) > TTL_lease (75s) > Deadline_local (60s)`.
- **Solution:** Confirmed that the 90-second companion TTL is intentional, technically necessary, and correct. Updated `TASK_015_REDIS_PRESENCE_LEASES_AND_WEBSOCKET_LIFECYCLE.md` (Sections 3.2 and 5.1) and `docs/learning/TASK_015.md` to formally document this distinction.
- **Technical Reasoning:** The companion key is solely an ownership mapping and is never used to determine whether a user is online (which is derived strictly from `userConnsKey` where `score > nowMs`). The companion key is actively deleted by `removeLease` during normal socket shutdown; the 90-second TTL acts strictly as an ungraceful crash fallback without risking stale presence.
- **Verification:** Validated by Check 1, Check 8, and Check 9 in Section 18 of `backend/scripts/smoke.js`.
- **Learning:** Companion keys, tombstones, and ownership markers in distributed stores must always outlive the logical resource they guard by a defined safety buffer.

---

## 5. Phase 1 Verification Results

All 18 sections of the Relay cumulative smoke test suite (`backend/scripts/smoke.js`) were executed and passed 100%.

| Section | Description | Status | Details |
|---|---|---|---|
| Section 1 | Liveness and Readiness Probes | **Passed** | `GET /health/live`, `GET /health/ready` |
| Section 2 | Swagger UI API Documentation | **Passed** | `GET /api/docs/` |
| Section 3 | Origin and CSRF Protection | **Passed** | Trusted, untrusted, and missing origins |
| Section 4 | Rate Limiting Infrastructure | **Passed** | Sliding window rate limiting and headers |
| Section 5 | Cryptographic Foundation | **Passed** | Argon2id hashing and JWT token lifecycle |
| Section 6 | Token Extraction and Cookies | **Passed** | Cookie extraction and duplicate prevention |
| Section 7 | Authentication Routes | **Passed** | Signup, signin, signout, validation, masking |
| Section 8 | Protected Me Endpoint | **Passed** | Authenticated user profile retrieval |
| Section 9 | User Directory and Pagination | **Passed** | Directory listing, cursor pagination, search |
| Section 10 | Direct Message History | **Passed** | Microsecond tie-breakers and cursor history |
| Section 11 | WebSocket Gateway Foundation | **Passed** | Upgrade, framing, heartbeat, rate limiting |
| Section 12 | WebSocket Direct Messaging | **Passed** | Delivery, idempotency, failure modes |
| Section 13 | Redis Pub/Sub Integration | **Passed** | Multi-instance routing and resubscription |
| Section 14 | Group Management | **Passed** | Group lifecycle, membership roles, cascade |
| Section 15 | Group Messaging and History | **Passed** | Group delivery, history cursors, ACK isolation |
| Section 16 | Typing Indicators & Membership Cache | **Passed** | Ephemeral typing, local cache, invalidation |
| Section 17 | Read Receipts and Read State | **Passed** | CTE atomicity, delivery state, post-commit notifications |
| **Section 18** | **TASK-015 Redis Presence Leases & Lifecycle** | **Passed** | **All 20 verification checks passed** |

### Section 18 Specific Breakdown:
- **Check 1:** Fresh connection lease creation (`status = 'CREATED'`, `userOnline = true`, `transition = true`, `opPerf = 1`, `score` and companion key set) -> **Passed**
- **Check 2:** Duplicate connection handling (`status = 'COALESCED_DUPLICATE'`, `transition = false`, `opPerf = 1`) -> **Passed**
- **Check 3:** Valid lease refresh (`status = 'REFRESHED'`, `transition = false`, `opPerf = 1`, expiry extended) -> **Passed**
- **Check 4:** Refresh of missing target alone (`status = 'MISSING_LEASE'`, `userOnline = false`, `opPerf = 0`) -> **Passed**
- **Check 5:** Refresh of expired target (`status = 'EXPIRED_LEASE'`, `userOnline = false`, `opPerf = 1`, candidate preserved in `active_users`) -> **Passed**
- **Check 6:** Removal of valid target (`status = 'REMOVED'`, `userOnline = false`, `transition = true`, `opPerf = 1`, keys deleted) -> **Passed**
- **Check 7:** Removal of missing target (`status = 'NOT_FOUND_OR_EXPIRED'`, `userOnline = false`, `transition = false`) -> **Passed**
- **Check 8:** Removal of expired target with companion key deletion (**Phase 1 Defect Fix**) -> **Passed**
- **Check 9:** Companion-key ownership conflict handling (`OWNERSHIP_CONFLICT`, zero writes across create, refresh, remove) -> **Passed**
- **Check 10 & 11:** Companion-key ownership protection (no deletion of another user's key) -> **Passed**
- **Check 12 & 13:** Multiple connections per user and online/offline transition lifecycle -> **Passed**
- **Check 14:** `active_users` index convergence:
  - Scenario 7.2.10 (Case A): Missing `active_users` entry repaired by `refreshLease` -> **Passed**
  - Scenario 7.2.11 (Case B): Stale future score corrected down to `maxValid` by `refreshLease` -> **Passed**
  - Scenario 7.2.12: Missing-target index repair in `removeLease` -> **Passed**
- **Check 15:** Expired-candidate preservation in `active_users` for sweeper discovery -> **Passed**
- **Check 16:** `sweepUser` behavior:
  - Precondition assertion on future score (`PRECONDITION_FAILED`, `opPerf = 0`) -> **Passed**
  - Offline user sweep (`SWEPT_OFFLINE`, candidate removed, companion keys deleted) -> **Passed**
- **Check 17:** Concurrent operations and reconnect races (dual-client simulation) -> **Passed**
- **Check 18:** Gateway termination behavior (automatic lease creation and teardown on socket close) -> **Passed**
- **Check 19:** Redis offline / unavailable behavior (safe throw, fail-closed handling) -> **Passed**
- **Check 20:** `operationPerformed` semantics verification (`1` for mutations, `0` for read-only) -> **Passed**

---

## 6. Final Reflection
TASK-015 establishes a resilient, production-ready presence lease infrastructure for Relay V1. By combining the transactional atomicity of pure Redis Lua scripts with the monotonic precision of in-process timers and strict promise serialization, Relay eliminates stale online status, prevents ownership hijacking, guarantees index convergence, and ensures clean lifecycle cleanup without introducing external distributed locking mechanisms or fragile client-side cancellation hacks.
