# TASK-015: Redis Presence Leases, Atomic Operations and WebSocket Lifecycle

**Status:** Implementation Complete / Awaiting Acceptance
**Priority:** High
**Type:** Backend / WebSocket / Redis Infrastructure
**Architecture:** Modular Monolith
**Implementation:** Node.js, JavaScript (ES Modules), Redis, ioredis, WebSocket (`ws`), PostgreSQL

---

# 1. Objective

Implement a reliable Redis-backed presence management system for Relay.

The system must manage multiple active WebSocket connections belonging to the same user, maintain connection leases, handle connection expiry, prevent ownership conflicts, and maintain an accurate global index of potentially online users.

The implementation must provide atomic Redis operations through Lua scripts and integrate presence management with the existing WebSocket gateway lifecycle.

The primary objectives are:

1. Implement Redis-backed connection leases.
2. Support multiple simultaneous connections per user.
3. Implement atomic presence operations using Lua.
4. Prevent ownership conflicts and stale connection refreshes.
5. Maintain the `active_users` index consistently.
6. Handle expired and disconnected connections safely.
7. Integrate lease management with the WebSocket gateway.
8. Implement safe connection termination and Redis operation serialization.
9. Implement the `sweepUser` operation for expired connection cleanup.
10. Test concurrency, reconnect races, failure scenarios, and lifecycle behaviour.

The implementation must follow the finalized implementation specification and must not introduce unrelated architectural changes.

---

# 2. Scope

## 2.1 Included

- Redis presence data structures.
- Connection lease creation.
- Connection lease refresh.
- Connection lease removal.
- Expired connection cleanup.
- Atomic Lua scripts.
- Ownership conflict protection.
- Target-lease fencing.
- `active_users` index reconciliation.
- Expired-candidate preservation.
- WebSocket gateway lifecycle integration.
- Per-connection Redis operation serialization.
- Local connection termination deadline.
- Redis client configuration.
- Phase 1 verification scenarios.
- Learning and implementation documentation.

## 2.2 Excluded

- Redis Cluster implementation.
- Distributed multi-region presence.
- Guaranteed hard real-time cleanup under arbitrary network failures.
- New messaging features.
- Unrelated database schema changes.
- Uncreated future task functionality (such as possible future scheduled background sweeper runners or presence query APIs).
- Any future architecture that has not yet been formally designed.

Future tasks may extend this foundation, but TASK-015 must be independently implementable and testable.

---

# 3. Redis Architecture

TASK-015 uses three Redis key structures.

## 3.1 User Connections ZSET

Key:

`relay:presence:user:<userId>:connections`

Type: Sorted Set

Structure:

| Member | Score |
|---|---|
| connectionId | lease expiry timestamp |
| connectionId | lease expiry timestamp |

Each member represents one active WebSocket connection.

The score represents the connection lease expiry in Unix epoch milliseconds.

A connection is logically valid when:

`score > Redis TIME`

Expired connections are those satisfying:

`score <= Redis TIME`

Sorted-set members do not have individual TTLs. Therefore, expired members must be pruned through the atomic presence operations and cleanup mechanism.

## 3.2 Connection Companion Key

Key:

`relay:presence:connection:<connectionId>`

Type: String

Value:

`userId`

TTL:

`90 seconds (75-second lease duration + 15-second companion safety buffer)`

This key establishes ownership of a connection ID. The 15-second safety buffer ensures the companion key strictly outlives the logical connection lease (`TTL_companion (90s) > TTL_lease (75s)`), guaranteeing that ownership validation and target-lease fencing remain enforceable throughout the lease's lifetime and during background sweep or delayed cleanup.

Before modifying or deleting this key, operations must validate its owner.

If the key exists and its stored user ID differs from the user being processed, the operation must abort with an ownership conflict.

A missing companion key may be restored during a valid refresh, provided the target lease itself remains valid.

## 3.3 Active Users ZSET

Key:

`relay:presence:active_users`

Type: Sorted Set

Structure:

| Member | Score |
|---|---|
| userId | maximum valid connection expiry |

The score represents the maximum valid lease expiry across the user's connections.

This structure acts as an acceleration and discovery index.

It is not the authoritative source of online status.

The authoritative online check is whether the user's connection ZSET contains at least one unexpired connection.

An expired candidate may temporarily remain in `active_users` so the cleanup mechanism can discover and process it.

---

# 4. Core Architectural Invariants

All four Lua operations must preserve the following invariants.

## 4.1 Redis TIME is authoritative

Redis `TIME` is the only authority for lease expiry calculations.

Do not calculate Redis lease timestamps using:

- `Date.now()`
- Application server wall-clock timestamps
- Client-provided timestamps

The Node.js process may use `performance.now()` for local elapsed-time calculations and deadline enforcement.

These clocks serve different purposes.

## 4.2 Online status is determined by valid leases

A user is online when at least one connection has a score greater than Redis TIME.

The `active_users` ZSET is not the source of truth.

## 4.3 Ownership protection

If a companion key exists with a different owner:

- Abort the operation.
- Return `OWNERSHIP_CONFLICT`.
- Do not modify another user's companion key.
- Do not perform destructive cleanup based on incorrect ownership.

## 4.4 Target-lease fencing

Once a target connection lease is missing or expired:

- Refresh must not recreate it.
- Refresh must not extend it.
- Removal must not accidentally recreate it.
- The operation may safely clean up an owned companion key.
- Other valid connections belonging to the same user must remain unaffected.

## 4.5 Expired-candidate preservation

Before destructive pruning, preserve an expired candidate in `active_users` when necessary and when no valid connection remains.

This ensures the cleanup mechanism can discover the user.

Do not prematurely remove the only discovery reference to an expired user.

## 4.6 Index convergence

Whenever an operation inspects a user's connection ZSET and finds valid connections, it must reconcile `active_users` to the maximum valid connection expiry.

This applies to:

- `createLease`
- `refreshLease`
- `removeLease`
- `sweepUser`

The index must be corrected even when the operation does not otherwise change the target connection.

## 4.7 Operation performed semantics

Use a consistent `operationPerformed` field.

- `1`: At least one Redis mutation command was executed.
- `0`: The operation was strictly read-only.

This describes whether a mutation command was executed, not whether the stored value necessarily changed.

For example, executing `ZADD` with a score identical to the existing score still counts as a mutation command being executed.

---

# 5. Redis Lease Configuration

## 5.1 Lease duration and TTL hierarchy

The system enforces a strict hierarchical timing relationship:

1. **Local gateway termination deadline:** 60 seconds (`PRESENCE_TERMINATION_DEADLINE_MS = 60000`).
2. **Redis connection lease duration:** 75 seconds (`PRESENCE_LEASE_TTL_SECONDS = 75`).
3. **Companion key safety buffer:** 15 seconds (`PRESENCE_COMPANION_SAFETY_BUFFER_SECONDS = 15`).
4. **Companion key and userConnsKey TTL:** 90 seconds (`leaseTtlSeconds + companionBufferSeconds = 75 + 15 = 90s`).

### Architectural rationale for the 15-second companion safety buffer:
- **Prevent premature ownership loss:** Sorted-set members do not expire via Redis TTL; their validity is determined by `score > nowMs`. If the companion string key had an identical 75-second TTL, network latency or clock skew could cause the companion key to expire while the member score was still technically valid in Redis `TIME`. This would cause concurrent operations to lose ownership provenance (`GET connKey` returning `nil`).
- **Preserve target-lease fencing during cleanup:** When an expired lease is cleaned up by `removeLease` or the `sweepUser` operation (which can be invoked by future periodic background cleanup jobs), the companion key must still exist so the cleanup script can verify `cOwner == userId` and delete it deterministically.
- **No stale presence impact:** The companion key is solely an ownership mapping and is never used to determine whether a user is online. Online presence is calculated exclusively from unexpired sorted-set members (`score > nowMs`).

## 5.2 Redis client configuration

Use the finalized ioredis configuration:

```js
{
  enableOfflineQueue: false,
  connectTimeout: 2000,
  maxRetriesPerRequest: 1,
  lazyConnect: true
}
```

Do not silently change these settings.

## 5.3 Important failure behaviour

An in-flight Redis command cannot necessarily be cancelled by dropping its Promise.

A Promise timeout does not prove that Redis did not execute the command.

A Redis client rejection also does not prove that Redis did not execute the script.

Therefore, connection lifecycle logic must account for unresolved Redis operations.

---

# 6. Atomic Lua Operations

Implement four atomic Redis operations.

All operations must follow the finalized Lua pseudocode and branch behaviour from the finalized implementation specification.

## 6.1 createLease

Purpose:

Create a new connection lease for a user.

Responsibilities:

1. Obtain Redis TIME.
2. Check companion-key ownership.
3. Determine whether the user currently has a valid connection.
4. Handle duplicate connection IDs.
5. Preserve expired candidates when required.
6. Prune expired connections.
7. Create or extend the appropriate lease according to the finalized duplicate-handling rules.
8. Set the companion key and its TTL.
9. Recompute the maximum valid connection expiry.
10. Reconcile `active_users`.
11. Return the correct status and online-transition information.

Important statuses include:

- `CREATED`
- `COALESCED_DUPLICATE`
- `OWNERSHIP_CONFLICT`
- `EXPIRED_LEASE`

The exact response fields must follow the finalized design.

## 6.2 refreshLease

Purpose:

Refresh a valid connection lease.

Responsibilities:

1. Obtain Redis TIME.
2. Validate companion-key ownership.
3. Locate the target lease.
4. Reject a missing or expired target without recreating it.
5. Preserve expired candidates when required.
6. Prune expired connections where permitted.
7. Extend only a valid target lease.
8. Restore a missing companion key only for a valid target.
9. Recompute maximum valid connection expiry.
10. Reconcile `active_users`.

Important statuses include:

- `REFRESHED`
- `MISSING_LEASE`
- `EXPIRED_LEASE`
- `OWNERSHIP_CONFLICT`

A missing target with other valid connections must still trigger index reconciliation.

An expired target must never be refreshed.

## 6.3 removeLease

Purpose:

Remove a connection lease safely.

Responsibilities:

1. Obtain Redis TIME.
2. Validate companion-key ownership.
3. Locate the target connection.
4. Handle missing and expired targets.
5. Delete the companion key only when owned by the user being processed.
6. Remove valid target leases.
7. Preserve expired candidates when required.
8. Reconcile `active_users` when other valid connections remain.
9. Correctly determine online/offline transitions.

Important statuses include:

- `REMOVED`
- `NOT_FOUND_OR_EXPIRED`
- `OWNERSHIP_CONFLICT`

### Important correction

For a missing or expired target, the companion key must be deleted if it belongs to the user.

Conceptually:

```lua
if (not connScore or connScore <= now) and existingOwner == userId then
  redis.call('DEL', connKey)
  opPerf = 1
end
```

Adapt this to the actual implementation and ensure it is consistent with the finalized branch logic.

Do not delete a companion key belonging to another user.

Do not recreate or extend the target lease.

If other valid connections remain, reconcile `active_users` to their maximum valid expiry.

## 6.4 sweepUser

Purpose:

Clean up expired connection records for a candidate user.

Responsibilities:

1. Obtain Redis TIME.
2. Check the user's candidate entry in `active_users`.
3. Avoid processing candidates that are not yet eligible.
4. Identify expired connection IDs.
5. Check companion-key ownership.
6. Delete only companion keys owned by the user being swept.
7. Prune expired connection members.
8. Reconcile `active_users` if valid connections remain.
9. Remove the candidate from `active_users` when no valid connection remains.

Important statuses include:

- `RESCHEDULED_VALID`
- `SWEPT_OFFLINE`

This operation is part of TASK-015 itself.

Do not assume that a future task already exists to provide this functionality.

---

# 7. WebSocket Gateway Lifecycle Integration

Integrate the presence lease operations into the existing WebSocket gateway.

## 7.1 Local termination deadline

Use a 60-second local termination deadline.

Use:

`performance.now()`

for monotonic elapsed-time calculations.

Do not use Redis TIME for local elapsed-time measurement.

## 7.2 Connection lifecycle

When the local deadline is reached:

1. Synchronously transition the connection lifecycle to `TERMINATING`.
2. Terminate the WebSocket.
3. Reject subsequent heartbeat/pong processing.
4. Queue the corresponding lease removal after earlier Redis operations settle.

The lifecycle transition must happen locally without waiting for Redis.

## 7.3 Redis operation serialization

Serialize per-connection Redis operations through:

`ws._leaseOpPromise`

The next operation must wait for the actual settlement of the previous network operation.

Do not use `Promise.race()` to simulate cancellation.

When termination occurs, append `removeLease` after any preceding refresh operation has actually settled.

If a Redis operation remains unresolved, the local socket must still terminate.

The Redis companion-key TTL and cleanup operation provide fallback cleanup mechanisms.

## 7.4 Timing limitation

The nominal timing relationship is:

- Local termination: 60 seconds.
- Redis lease expiry: 75 seconds.

The combined event-loop scheduling delay and Redis settlement delay must remain below the remaining 15-second window for cleanup to occur before lease expiry.

This is not an unconditional hard real-time guarantee.

Document this limitation accurately.

---

# 8. Testing and Verification

Implement and execute the TASK-015 Phase 1 verification scenarios.

The verification must cover the four Lua operations and gateway integration.

## 8.1 Required scenarios

At minimum, verify:

1. Fresh connection creation.
2. Duplicate connection handling.
3. Valid lease refresh.
4. Missing-target refresh.
5. Expired-target refresh.
6. Valid-target removal.
7. Missing-target removal.
8. Expired-target removal.
9. Companion-key ownership conflict.
10. Companion-key deletion for the correct owner.
11. Protection against deleting another user's companion key.
12. Multiple connections belonging to one user.
13. Online/offline transition correctness.
14. `active_users` index convergence.
15. Expired-candidate preservation.
16. `sweepUser` behaviour.
17. Concurrent operations and reconnect races.
18. Gateway termination behaviour.
19. Redis unavailable/offline behaviour.
20. `operationPerformed` semantics.

## 8.2 Previously identified scenarios

Include the following design-review scenarios:

- 7.2.10: Missing `active_users` entry repair.
- 7.2.11: Stale future score correction.
- 7.2.12: Missing-target index repair.

Also add verification for the final companion-key deletion correction in `removeLease`.

## 8.3 Existing project verification

Run the relevant existing project tests and smoke tests.

Do not claim a test passed unless it was actually executed.

If a test requires unavailable infrastructure, document:

- Why it could not be executed.
- What infrastructure is missing.
- What behaviour remains unverified.

---

# 9. Acknowledged Limitations

The following limitations are known and must be documented.

They must not automatically become new design blockers.

## 9.1 Unresolved Redis commands

A silent TCP black hole can leave an in-flight Redis Promise unresolved.

The local socket can terminate, but the Redis operation queue may remain blocked until the underlying operation settles.

## 9.2 Client timeout limitations

Client-side timeouts do not guarantee cancellation of a Redis command that may already be executing.

## 9.3 Event-loop delays

Event-loop scheduling delays can affect local termination timing.

## 9.4 Lease timing

The 60-second local termination deadline and 75-second Redis lease expiry do not provide an unconditional cleanup guarantee under arbitrary network and scheduling delays.

## 9.5 TCP half-open verification

Realistic TCP half-open behaviour requires dedicated fault-injection infrastructure, such as Toxiproxy.

If that infrastructure is unavailable, document the verification gap instead of claiming the scenario was tested.

## 9.6 Limitation handling

For every acknowledged limitation, document:

1. Description.
2. Root cause.
3. Potential impact.
4. Current mitigation.
5. Possible future improvement.

Clearly distinguish acknowledged limitations from newly discovered implementation defects.

A genuine correctness or security defect must still be fixed before acceptance.

---

# 10. Documentation and Learning Deliverables

After implementation and verification, update the relevant architecture documentation and create:

`docs/learning/TASK_015.md`

This document must describe the actual implementation.

It must not merely reproduce the design proposal.

## 10.1 Architecture and implementation explanation

Document:

- Redis key structures.
- Lease lifecycle.
- All four Lua operations.
- Ownership protection.
- Target-lease fencing.
- `active_users` reconciliation.
- Expired-candidate preservation.
- Gateway lifecycle.
- Redis operation serialization.
- Failure handling.
- Testing and verification results.

## 10.2 Acknowledged limitations

Include all known limitations from Section 9.

Explain their root causes and current mitigations.

## 10.3 Problems encountered and solutions

Include a dedicated section:

**Problems Encountered During TASK-015 and Their Solutions**

Reconstruct the important problems encountered during:

- Design reviews.
- Implementation.
- Debugging.
- Testing.
- Integration.

For every problem, document:

1. Problem: What went wrong?
2. Context: Where did it occur?
3. Root cause: Why did it happen?
4. Investigation: How was it identified?
5. Solution: What exact change resolved it?
6. Technical reasoning: Why is the solution correct?
7. Verification: How was it validated?
8. Learning: What engineering concept should be understood?

Include the previously identified issues:

- Missing `active_users` reconciliation in the `refreshLease` missing-target branch.
- Missing `active_users` reconciliation in the `removeLease` missing/expired-target branch.
- Companion-key deletion inconsistency.
- `operationPerformed` semantics.
- Target-lease fencing.
- Companion-key ownership protection.
- Expired-candidate preservation.
- Redis command settlement and operation serialization.
- Gateway termination deadlines and lease expiry timing.

These are examples, not an exhaustive list.

Only document problems supported by the actual development history and implementation.

Do not invent problems, claim unimplemented fixes were implemented, or claim unexecuted tests passed.

## 10.4 Learning objectives

Explain the relevant concepts using examples from the actual implementation:

- Redis sorted sets.
- Lease-based presence.
- Redis server TIME versus application monotonic clocks.
- Atomic Lua scripts.
- Race-condition prevention.
- Idempotency.
- Ownership validation.
- Fencing.
- Distributed state reconciliation.
- Promise serialization.
- WebSocket lifecycle management.
- Redis/network failure handling.
- TTL-based cleanup.
- Sweeper-based cleanup.
- Concurrent distributed-system testing.

The objective is to make TASK_015 a reusable technical learning resource.

---

# 11. Final Acceptance Criteria

TASK-015 can be accepted when:

1. All four Lua operations are implemented.
2. All operations follow the finalized architectural invariants.
3. Companion-key ownership protection works correctly.
4. Target-lease fencing works correctly.
5. The `active_users` index converges correctly.
6. Expired candidates are preserved when required.
7. Gateway lifecycle integration is complete.
8. Per-connection Redis operations are serialized correctly.
9. Required executable tests pass.
10. Remaining infrastructure limitations are documented.
11. No unresolved genuine correctness or security blockers remain.
12. Documentation reflects the actual implementation.
13. `docs/learning/TASK_015.md` includes acknowledged limitations and a problem-and-solution summary.
14. No unrelated task functionality has been introduced.

---

# 12. Final Review and Completion

Perform a complete design-to-implementation review.

Verify:

- Redis key structures.
- Lua atomicity.
- Ownership protection.
- Target-lease fencing.
- Index convergence.
- Expired-candidate preservation.
- Online/offline transitions.
- Gateway lifecycle.
- Promise serialization.
- Failure handling.
- Test results.
- Documentation accuracy.
- Regression safety.

Run:

```bash
git diff --check
```

Run the relevant test suite and smoke tests.

Inspect the final Git diff and working tree.

### Final verdict

If all acceptance criteria pass:

**TASK-015: IMPLEMENTATION COMPLETE AND VERIFIED (AWAITING DEVELOPER ACCEPTANCE)**

If a genuine correctness or security blocker remains, report the exact issue and evidence. Do not mark ready for acceptance prematurely.

Do not keep TASK-015 in an endless review cycle over already acknowledged limitations.

Do not design or implement uncreated future tasks or features (such as scheduled background sweeper runners or user presence status query APIs).

Do not commit or push automatically.

Stop after the final report and wait for explicit user acceptance and commit instructions.

---

# 13. Final Report Format

Return:

1. Final correction made.
2. Files created and modified.
3. Redis Lua implementation summary.
4. Gateway lifecycle implementation summary.
5. Tests executed and actual results.
6. Tests not executed and reasons.
7. Acknowledged limitations.
8. Problems encountered and solutions.
9. Documentation completed.
10. Design-to-implementation consistency review.
11. Git diff and working-tree status.
12. Final acceptance readiness status.

**Final objective:** Deliver a complete, tested, documented Redis-backed presence and WebSocket lifecycle implementation for Relay, with no dependency on future tasks that have not yet been designed or added to the project directory.
