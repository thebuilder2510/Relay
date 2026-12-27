# TASK-013: Typing Events and Membership Cache

**Status:** Not started  
**Task type:** Phase 1 implementation  
**Learning record:** `docs/learning/TASK_013.md`

## Objective

Implement direct and group typing notifications, plus a bounded process-local membership cache used only to optimize group-typing authorization. Add cross-instance membership invalidation over the existing Redis Pub/Sub infrastructure.

## Hard dependencies

- TASK-010: Redis Pub/Sub integration
- TASK-011: group membership mutation paths

TASK-013 does **not** depend on TASK-012. Group messaging/history is independent of typing and membership-cache invalidation.

## Rate-limit contract

Use the already approved policy from `API_SPEC.md`:

- 5 typing events per user/target pair per second for direct typing.
- 5 typing events per user/group pair per second for group typing.
- Shared Redis-backed enforcement is required across backend instances.
- Redis unavailability fails closed with `503 DEPENDENCY_UNAVAILABLE`.
- Over-limit commands receive a structured `RATE_LIMITED` error.

Do not introduce alternative thresholds or windows.

## Requirements and scope

### A. Direct typing events

1. Implement inbound `typing` and `stop_typing`.
2. Validate the canonical WebSocket envelope and request ID. Validate target UUIDs.
3. Derive sender identity from authenticated socket state.
4. Validate that the target user exists and is a valid direct-conversation target under the approved API/business rules.
5. Apply the direct typing rate limit per authenticated user/target pair.
6. Forward transient `typing` and `stop_typing` notifications to the target through `relay:pubsub:messages`.
7. Do not persist typing state and do not send a success ACK. Invalid payloads, authorization failures, unknown events, dependency failures, and rate-limit violations still return structured errors.

### B. Group typing events

8. Implement inbound `group_typing` and `group_stop_typing`.
9. Derive sender identity from authenticated socket state and validate `groupId`.
10. Authorize group typing using current membership. A short-lived local cache may optimize this typing-only check; on cache miss, query PostgreSQL.
11. Apply the group typing rate limit per authenticated user/group pair.
12. Forward transient notifications to other current group members through `relay:pubsub:messages`. Do not send the notification back to the initiating user.
13. Do not persist typing state and do not send success ACKs.

### C. Bounded membership cache

14. Implement a process-local bounded cache for `(groupId, userId)` membership checks, with the approved configuration:
    - `MEMBERSHIP_CACHE_TTL_MS=30000`
    - `MEMBERSHIP_CACHE_MAX_ENTRIES=10000`
15. Enforce both TTL and maximum entry count. Use a deterministic eviction policy (for example, LRU) and ensure expired entries are not treated as valid.
16. Cache only membership results used for typing authorization. Message-send authorization must continue to query PostgreSQL directly.
17. If Redis Pub/Sub becomes unavailable, bypass membership-cache reads and query PostgreSQL for typing authorization. Do not use stale cache entries as an outage fallback.
18. On Pub/Sub reconnection, clear the local cache before resuming cache reads.

### D. Invalidation publication and consumption

19. Extend TASK-011's committed membership/role mutation flow. After PostgreSQL commits:
    - Invalidate the affected `(groupId, userId)` entry in the mutating instance immediately.
    - Publish `membership.invalidated` on `relay:pubsub:membership` using the shared versioned envelope.
20. Use the canonical event envelope:
    ```json
    {
      "event": "membership.invalidated",
      "version": 1,
      "occurredAt": "2026-11-03T10:30:00.000Z",
      "payload": {
        "groupId": "uuid",
        "userId": "uuid"
      }
    }
    ```
21. Validate incoming envelopes and event-specific payloads. Every instance invalidates the corresponding local cache entry on receipt. Unknown event names/versions are safely ignored and logged; malformed known events are rejected and logged.
22. If invalidation publication fails after the database commit, log and meter the failure. The 30-second TTL is a fallback for eventual expiry, but while Pub/Sub is known to be unavailable, cache reads must remain bypassed.
23. If the invalidation subscriber disconnects or Pub/Sub health is lost, mark cache reads unavailable/bypassed. On reconnect, clear the cache before marking it usable.
24. PostgreSQL remains the source of truth. Never use cache as the sole authorization source for direct or group message sending.

### E. Smoke checks and documentation

25. Extend the existing cumulative smoke script with representative direct typing, group typing authorization, fire-and-forget ACK behavior, and cross-instance invalidation behavior where the local test setup can exercise it.
26. Document the four typing event contracts, error behavior, rate limits, cache bounds, and invalidation envelope in the existing WebSocket/API documentation.

## Acceptance criteria

- [ ] `typing`, `stop_typing`, `group_typing`, and `group_stop_typing` are implemented.
- [ ] All four events require a valid request envelope and return structured errors for invalid commands.
- [ ] No success ACK is sent for any typing event.
- [ ] Direct and group typing rate limits use the approved 5-per-user/target-or-group/second policy.
- [ ] Group typing authorization uses current membership, with cache used only as an optimization.
- [ ] Cache enforces 30-second TTL and 10,000-entry maximum.
- [ ] Membership mutations invalidate the local cache after commit and publish the versioned invalidation event.
- [ ] Every instance consumes invalidation events and evicts the affected entry.
- [ ] Cache reads are bypassed during Pub/Sub outage and cache is cleared before reads resume after reconnect.
- [ ] Message-send authorization still queries PostgreSQL.
- [ ] Smoke checks cover representative typing and invalidation behavior.

## Plan-first gate

Before changing code, the agent must:

1. Inspect approved specs, TASK-010/TASK-011 implementation, and current repository state.
2. Confirm the event contracts, rate-limit values, cache behavior, and publication timing.
3. Present concrete acceptance criteria and an implementation plan.
4. Identify expected files, Redis channels, cache lifecycle, and failure behavior.
5. Wait for explicit developer approval before implementation.

If repository state or approved specifications contradict this task, stop and explain the conflict. Do not silently change approved contracts.

## Mandatory Phase 1 verification

Keep verification minimal and specific:

- Run relevant syntax/import/startup checks.
- Verify one direct and one group typing flow.
- Verify no success ACK is sent.
- Verify group typing is rejected for a non-member.
- Verify cache invalidation and outage bypass with the available local setup.
- Run `npm run smoke` only if the cumulative runner exists.
- Record exact commands and actual results in `docs/learning/TASK_013.md`.

Do not create a separate persistent smoke runner or comprehensive automated suite. Extend only `scripts/smoke.js`.

## Explicit exclusions

- Group message sending/history: TASK-012.
- Presence lease lifecycle and online/offline transitions: presence tasks.
- Message-send authorization through cache: prohibited.
- Comprehensive Phase 2 tests and Phase 3 DevOps/load tests.

## Definition of done

- [ ] Implementation matches approved specifications.
- [ ] Acceptance criteria are verified with actual commands/results.
- [ ] Existing cumulative smoke checks still pass, where applicable.
- [ ] Diff is reviewed for unrelated changes and scope expansion.
- [ ] `docs/learning/TASK_013.md` records actual implementation and verification.
- [ ] Limitations, skipped checks, and unresolved issues are reported honestly.
- [ ] Developer reviews and explicitly accepts the task.

The agent may report the task as ready for developer review. Only the developer can mark it accepted.
