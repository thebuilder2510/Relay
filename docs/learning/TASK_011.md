# TASK-011: Group Management Learning Record

## 1. Task outcome
- **Goal:** Implement the V1 group creation, listing, details, membership, role-management, self-leave, and explicit deletion REST APIs defined in `API_SPEC.md` (§3.7–§3.9, §3.11–§3.14), `PROJECT_SPEC.md`, and `DATABASE.md`, strictly enforcing concurrency safety with pessimistic row locking and adhering to the modular monolith architecture.
- **Final status:** Passed verification (ready for developer review)
- **Related specifications:** `Tasks/TASK_011_GROUP_MANAGEMENT.md`, `API_SPEC.md`, `DATABASE.md`, `ARCHITECTURE.md`, `PROJECT_SPEC.md`

---

## 2. Concepts learned

### 1. Pessimistic Row Locking (`SELECT ... FOR UPDATE`) on Parent Aggregate
- **Explanation:** When concurrent transactions attempt to modify child rows (such as adding members to `group_members`), querying existing child row counts without locking allows race conditions: multiple transactions can concurrently observe count = 99 and insert the 100th and 101st members, exceeding the aggregate capacity limit (`GROUP_MAX_MEMBERS=100`). Acquiring an exclusive row lock on the parent group (`SELECT id FROM groups WHERE id = $1 FOR UPDATE`) at the start of the transaction serializes all membership mutations targeting that group.
- **Where Relay uses it:** In `backend/src/modules/groups/repository.js` (`lockGroup`) and `backend/src/modules/groups/service.js` across all membership mutations: member addition, member removal, member role update, and group deletion.
- **Why this approach was chosen:** It provides deterministic serialization at the database layer without introducing distributed Redis locks or complex retry mechanisms. In-flight transactions wait on the parent row lock, and once acquired, observe the fully committed state of preceding transactions.

### 2. Strict Authorization Ordering within Locked Transactions
- **Explanation:** In multi-user distributed systems, performing authorization checks outside or before acquiring database locks creates a time-of-check to time-of-use (TOCTOU) vulnerability: an admin could be demoted or removed concurrently between the authorization check and the mutation execution.
- **Where Relay uses it:** `groupsService` enforces the strict sequence:
  `BEGIN` → `SELECT ... FOR UPDATE` (group lock) → caller membership check (concealed 404) → admin privilege check (403) → target existence and invariant enforcement (capacity, last-admin) → mutation → `COMMIT`.
- **Why this approach was chosen:** Because the parent group row is locked before verifying caller membership and role, no concurrent transaction can alter the caller's role or membership while the current transaction is evaluating and executing.

### 3. Invariant Enforcement: Sole-Admin Protection and Concurrency Safety
- **Explanation:** A group must never be left in an orphaned state without an admin. An admin cannot leave, be removed, or be demoted unless another admin already exists in the group. If two admins concurrently attempt to demote themselves or leave simultaneously, non-locking checks would let both succeed, leaving 0 admins.
- **Where Relay uses it:** In `groupsService.updateMemberRole` and `groupsService.removeMember`.
- **Why this approach was chosen:** Under the `SELECT ... FOR UPDATE` lock, the admin count query (`SELECT count(*)::int FROM group_members WHERE group_id = $1 AND role = 'ADMIN'`) is serialized. The first demotion sees 2 admins and succeeds; the second demotion waits on the lock, subsequently reads count = 1, and is rejected with `409 CONFLICT`.

### 4. Concealed Membership Authorization (404 NOT_FOUND vs. 403 FORBIDDEN)
- **Explanation:** To protect user privacy and prevent membership enumeration attacks, accessing member-only resources (e.g. `GET /api/v1/groups/:groupId`) by an authenticated user who is not a member of that group must return HTTP `404 NOT_FOUND` rather than HTTP `403 FORBIDDEN`.
- **Where Relay uses it:** `groupsService.getGroupDetails`, `addMember`, `removeMember`, `updateMemberRole`, and `deleteGroup`.
- **Why this approach was chosen:** Returning 403 would disclose to an unauthorized caller that the group exists. Returning canonical `404 NOT_FOUND` completely conceals the group's existence from non-members.

### 5. Atomic Group Creation with Input Sanitization and Rollback
- **Explanation:** When creating a group with initial members, multiple validation and normalization rules apply simultaneously: deduplicating supplied member IDs, removing the creator's ID so the creator is not duplicated, verifying total size does not exceed `GROUP_MAX_MEMBERS`, and verifying every referenced user exists in `users`.
- **Where Relay uses it:** `groupsService.createGroup`.
- **Why this approach was chosen:** Running initial user validation and group/membership insertion in a single transaction guarantees atomicity: if any referenced user ID does not exist, the transaction rolls back, returns `404 NOT_FOUND`, and leaves zero orphan group or membership records in the database.

### 6. Foreign Key Cascades on Group Aggregate Deletion
- **Explanation:** Explicit group deletion is an aggregate purge. Instead of issuing multiple queries to delete child rows manually, relational foreign keys with `ON DELETE CASCADE` automatically and atomically delete dependent child rows.
- **Where Relay uses it:** PostgreSQL schema constraints:
  - `group_members (group_id) REFERENCES groups(id) ON DELETE CASCADE`
  - `group_messages (group_id) REFERENCES groups(id) ON DELETE CASCADE`
  Triggered by `DELETE FROM groups WHERE id = $1` in `groupsRepository.deleteGroup`.
- **Why this approach was chosen:** Ensures atomic cleanup of all associated members and messages in a single engine operation without multi-query overhead or partial deletion states.

### 7. Unified Authenticated HTTP Mutation Limiting
- **Explanation:** Group mutations and authentication mutations are state-changing HTTP operations subject to the specification's shared rate limits: 60 requests / 60 seconds per authenticated user and 120 requests / 60 seconds per client IP.
- **Where Relay uses it:** `backend/src/core/middleware/rateLimiter.js` exports `authenticatedMutationLimiter = [mutationUserLimiter, mutationIpLimiter]`, imported and applied across `authRouter` (`/signout`) and `groupsRouter` (all mutating routes).
- **Why this approach was chosen:** Reuses the exact same Redis keys (`relay:ratelimit:mutation:user:${userId}` and `relay:ratelimit:mutation:ip:${ip}`), ensuring rate limits are enforced across different feature modules without duplicate Redis keys, disparate counters, or divergent fail-closed logic.

---

## 3. Architecture and execution flow

### Transactional Sequence for Group Membership Mutations:
```
[Client Request]
       │
       ▼
[groupsRouter] (authenticate, validateOrigin, authenticatedMutationLimiter, validateParams, validateBody)
       │
       ▼
[groupsController] (extracts validated params/body, invokes service)
       │
       ▼
[groupsService]
       │ (1) pool.connect() -> BEGIN transaction
       ▼
[groupsRepository.lockGroup]
       │ (2) SELECT id FROM groups WHERE id = $1 FOR UPDATE
       │     [Acquires exclusive row lock on group]
       ▼
[Check Caller Membership]
       │ (3) SELECT role FROM group_members WHERE group_id = $1 AND user_id = $callerId
       │     - Missing -> ROLLBACK -> throw 404 NOT_FOUND (Concealed)
       ▼
[Check Authorization]
       │ (4) Admin check:
       │     - If operation requires admin and callerRole !== 'ADMIN' -> ROLLBACK -> throw 403 FORBIDDEN
       │     - If self-leave (callerId === targetUserId) -> proceed
       ▼
[Domain Invariants & Mutation]
       │ (5) Enforce domain rules:
       │     - Add member: check user exists (404), check dup (409), check count < 100 (400) -> INSERT
       │     - Remove/Leave: check target exists (404), if admin check count > 1 (409) -> DELETE
       │     - Update role: check target exists (404), if demote check count > 1 (409) -> UPDATE
       │     - Delete group: DELETE FROM groups -> cascades to members and messages
       ▼
[Commit & Release]
       │ (6) COMMIT transaction -> client.release()
       ▼
[HTTP Response: 200 / 201 / 204]
```

### Invariants:
1. `groups` row lock (`FOR UPDATE`) is acquired before checking caller membership or admin privileges on every mutating request.
2. Group size never exceeds `GROUP_MAX_MEMBERS=100`.
3. A group with at least one member always has at least one `ADMIN`.
4. Non-members receive `404 NOT_FOUND` for member-only group access (concealed membership).
5. Group creation is atomic: missing referenced user rolls back and persists 0 rows.
6. Group deletion cascades to both `group_members` and `group_messages`.
7. No Redis Pub/Sub publication or cache invalidation is performed in TASK-011 (deferred strictly to TASK-013).

---

## 4. Implementation decisions and trade-offs

1. **Pessimistic Row Lock on Parent Group:**
   - *Decision:* Used `SELECT id FROM groups WHERE id = $1 FOR UPDATE` as the entry barrier for all membership mutations.
   - *Rationale:* Completely prevents TOCTOU race conditions where concurrent additions exceed 100 members or concurrent demotions leave 0 admins.
2. **Reusing Authenticated Mutation Rate Limiter:**
   - *Decision:* Factored `mutationUserLimiter` and `mutationIpLimiter` into `rateLimiter.js` and exported `authenticatedMutationLimiter = [mutationUserLimiter, mutationIpLimiter]`. Updated `auth/routes.js` to reuse it and applied it to all group mutations.
   - *Rationale:* Ensures exact adherence to the shared rate limiting specification without duplicating Redis keys, counters, or maintenance.
3. **Route Parameter Validation Middleware (`validateParams`):**
   - *Decision:* Added `validateParams(schema)` to `backend/src/core/middleware/validate.js` to parse and sanitize route parameters (`:groupId`, `:userId`).
   - *Rationale:* Ensures invalid UUID route parameters are rejected at the Express routing boundary with uniform `400 VALIDATION_ERROR` responses before reaching controller or database layers.
4. **Separation of Scope (Zero Pub/Sub):**
   - *Decision:* Explicitly avoided introducing any temporary Redis Pub/Sub channels or membership cache invalidation publishers.
   - *Rationale:* Adheres strictly to the architectural boundary: TASK-013 owns the membership cache and its Pub/Sub invalidation topic.

---

## 5. Debugging symptoms, root causes, and fixes

1. **Smoke Test Assertion Property for Error Codes:**
   - *Symptom:* `[FAIL] Group creation with missing user returns ERROR_CODES.NOT_FOUND`.
   - *Root Cause:* In Section 14 smoke tests, assertions initially checked `missingUserRes.data?.code === 'NOT_FOUND'`. However, Relay's centralized `errorHandler` formats operational errors as `{ error: { code, message, details } }`.
   - *Fix:* Corrected the assertions in `backend/scripts/smoke.js` to inspect `res.data?.error?.code === 'NOT_FOUND'`.

---

## 6. Phase 1 verification results

The cumulative smoke test suite was executed via `npm run smoke`. All 488 assertions passed cleanly (391 prior assertions + 97 new Section 14 assertions):

```text
[smoke] Starting Section 14: TASK-011 Group Management...
[PASS] Group creation with missing user returns HTTP 404
[PASS] Group creation with missing user returns ERROR_CODES.NOT_FOUND
[PASS] No group row is persisted when initial user lookup fails
[PASS] Group creation exceeding capacity returns HTTP 400
[PASS] Group creation exceeding capacity returns VALIDATION_ERROR
[PASS] Group creation returns HTTP 201 Created
[PASS] Created group name matches
[PASS] Created group returns UUID id
[PASS] Group has exactly 3 initial members (creator not duplicated, memberIds deduped)
[PASS] Creator has ADMIN role
[PASS] Member 1 has MEMBER role
[PASS] Member 2 has MEMBER role
[PASS] List groups as admin returns HTTP 200
[PASS] Admin lists group with role ADMIN
[PASS] List groups as member returns HTTP 200
[PASS] Member lists group with role MEMBER
[PASS] Non-member does not list the group
[PASS] Member retrieves group details (HTTP 200)
[PASS] Group details returns all 3 members
[PASS] Non-member accessing group details returns concealed HTTP 404
[PASS] Non-member access returns ERROR_CODES.NOT_FOUND
[PASS] Non-admin adding member returns HTTP 403 FORBIDDEN
[PASS] Adding existing member returns HTTP 409 CONFLICT
[PASS] Duplicate member returns ERROR_CODES.CONFLICT
[PASS] Adding unknown user returns HTTP 404 NOT_FOUND
[PASS] Admin adding member returns HTTP 201
[PASS] Admin promoting member to ADMIN returns HTTP 200
[PASS] Updated role returned as ADMIN
[PASS] Non-admin updating role returns HTTP 403
[PASS] Concurrent admin demotions: exactly one 200 and one 409 CONFLICT
[PASS] Transactional locking ensures exactly 1 ADMIN remains after concurrent demotion attempt
[PASS] Sole admin demoting themselves returns HTTP 409 CONFLICT
[PASS] Demoting sole admin returns ERROR_CODES.CONFLICT
[PASS] Member self-leave returns HTTP 204 No Content
[PASS] Self-leaving member row deleted from group_members
[PASS] Non-admin removing another member returns HTTP 403
[PASS] Admin removing member returns HTTP 204 No Content
[PASS] Sole admin self-leave rejected with HTTP 409 CONFLICT
[PASS] Sole admin leave returns ERROR_CODES.CONFLICT
[PASS] Pre-seeded capacity test group has exactly 99 members
[PASS] Concurrent capacity additions: exactly one 201 Created and one 400 VALIDATION_ERROR
[PASS] Transactional locking ensures group size never exceeds GROUP_MAX_MEMBERS (100)
[PASS] Cascade test group, member, and message exist prior to deletion
[PASS] Admin group deletion returns HTTP 204 No Content
[PASS] Group row deleted
[PASS] Group members cascaded and deleted (0 rows)
[PASS] Group messages cascaded and deleted (0 rows)
[PASS] Mutating request without Origin header rejected with HTTP 403 FORBIDDEN
[PASS] Rate limit header X-RateLimit-Limit present on group mutation
[PASS] Rate limit header X-RateLimit-Remaining present on group mutation
[smoke] Cleaned up Section 14 test users, groups, and rate keys
--- All Smoke Tests Passed Successfully ---
```

---

## 7. Questions, unresolved points, and next steps

- **Unresolved points:** None. All acceptance criteria and concurrency invariants verified.
- **Next steps:** Wait for developer review and explicit acceptance of TASK-011 before committing and transitioning to TASK-012 (Group Messaging and History).

---

## 8. Final reflection

Implementing pessimistic locking on the parent group row proved essential for concurrency control. Both concurrent capacity additions (two requests trying to take the 100th slot in a 99-member group) and concurrent admin demotions (two admins attempting to demote themselves simultaneously) demonstrated the strength of database-level serialization: the parent lock completely serializes invariant checks and mutations, guaranteeing that Relay's business constraints hold under race conditions.
