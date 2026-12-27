# TASK-011: Group Management

**Status:** Completed (awaiting developer review)  
**Task type:** Phase 1 implementation  
**Learning record:** `docs/learning/TASK_011.md`

## Objective

Implement the V1 group creation, listing, details, membership, role-management, leave, and explicit deletion APIs defined in `API_SPEC.md` and `DATABASE.md`.

## Hard dependencies

- TASK-002: database schema and migrations
- TASK-003: backend foundation
- TASK-005: authenticated HTTP flows

TASK-011 does not depend on TASK-006 or TASK-007.

## Requirements and scope

1. Implement:
   - `POST /api/v1/groups`
   - `GET /api/v1/groups`
   - `GET /api/v1/groups/:groupId`
   - `POST /api/v1/groups/:groupId/members`
   - `DELETE /api/v1/groups/:groupId/members/:userId`
   - `PATCH /api/v1/groups/:groupId/members/:userId`
   - `DELETE /api/v1/groups/:groupId`
2. Follow the existing feature-module boundary: routes → controller → service → repository. Routes/controllers must not execute SQL; repositories own parameterized SQL; services own business rules and transactions.
3. Group creation and initial memberships must be inserted in one PostgreSQL transaction. The creator is an `ADMIN`; deduplicate supplied member IDs and validate that every referenced user exists.
4. Enforce authorization from authoritative PostgreSQL membership state. A caller who is not a member receives the specified concealed `404` for member-only group reads. A member lacking admin permission for an admin-only mutation receives `403`.
5. An admin may add members and remove another member. Any member may remove themselves through the same DELETE endpoint. A non-admin cannot remove another member.
6. Enforce the last-admin invariant transactionally. Lock the group row with `SELECT ... FOR UPDATE` for role changes and removals; do not rely on a pre-transaction or non-locking count. The last admin cannot leave, be removed, or be demoted unless another member is promoted in the same transaction.
7. The sole admin may explicitly delete the group through `DELETE /api/v1/groups/:groupId`. Group deletion is an explicit operation, not an implicit consequence of leaving.
8. Enforce the approved maximum group size and canonical errors. The task must use the exact limit already approved in the canonical specifications/configuration; do not introduce a new number or duplicate an independently maintained constant.
9. Apply the shared authenticated HTTP mutation limits: 60 per authenticated user and 120 per IP per 60 seconds. Redis-backed limits fail closed with `503 DEPENDENCY_UNAVAILABLE`; over-limit requests return `429 RATE_LIMITED`.
10. Document every implemented endpoint in the existing Swagger/OpenAPI specification, including cookie authentication, request/response schemas, status codes, and canonical errors.
11. Extend the existing cumulative smoke script with representative group creation, membership, authorization, last-admin, and group deletion checks.

## Membership mutation and cache invalidation ownership

TASK-011 performs the PostgreSQL membership mutation only. It must **not** publish `membership.invalidated` or introduce Redis Pub/Sub publication.

TASK-013 owns both sides of membership-cache invalidation: after a membership/role mutation commits, the mutation path added in TASK-011 must invoke the invalidation publisher introduced by TASK-013; every instance consumes the event and invalidates its local cache. This keeps publication and consumption together after the Redis Pub/Sub foundation exists.

Do not add a temporary publisher, `relay:membership` channel, or alternate invalidation mechanism in TASK-011.

## Acceptance criteria

- [x] All listed group and membership endpoints match `API_SPEC.md`.
- [x] Group creation and initial membership insertion are atomic.
- [x] Creator is `ADMIN`; added members default to `MEMBER` unless an authorized explicit role is requested.
- [x] Duplicate membership returns `409 CONFLICT`.
- [x] Non-members cannot access member-only group details.
- [x] Non-admins cannot perform admin-only operations.
- [x] Members can leave; admins can remove other members.
- [x] Last-admin removal, leave, and demotion are rejected with `409 CONFLICT` unless another admin is promoted in the same transaction.
- [x] The sole admin can explicitly delete the group.
- [x] Approved group-size limit and shared mutation limits are enforced.
- [x] Swagger/OpenAPI documents every implemented endpoint.
- [x] No membership invalidation publisher is added in this task.
- [x] Smoke checks cover the primary group lifecycle and authorization boundaries.

## Plan-first gate

Before changing code, the agent must:

1. Inspect the approved specs and current repository state.
2. Confirm the task agrees with those specs and dependencies.
3. Present concrete acceptance criteria and an implementation plan.
4. Identify expected files, API/database effects, transaction boundaries, and risks.
5. Wait for explicit developer approval before implementation.

If repository state or approved specifications contradict this task, stop and explain the conflict. Do not silently change approved contracts.

## Mandatory Phase 1 verification

Keep verification minimal and specific to this task:

- Run relevant syntax/import/startup checks.
- Verify the primary group lifecycle happy path.
- Verify at least one denied authorization path and the last-admin invariant.
- Run existing cumulative checks with `npm run smoke`, if the script exists.
- Record exact commands and actual results in `docs/learning/TASK_011.md`.
- Do not create a separate persistent smoke runner or a comprehensive test suite here.

The only cumulative smoke entry point is `npm run smoke`, backed by `scripts/smoke.js` and created in TASK-003. Extend that runner; do not create another one.

## Explicit exclusions

- Group-message sending and history: TASK-012.
- Typing events and membership-cache invalidation publication/consumption: TASK-013.
- Presence and delivery reconciliation: later presence/delivery tasks.
- Comprehensive Phase 2 unit/integration/security tests and Phase 3 DevOps/load tests.

## Definition of done

- [ ] Implementation matches approved specifications.
- [ ] Acceptance criteria are verified with actual commands/results.
- [ ] Existing cumulative smoke checks still pass, where applicable.
- [ ] Diff is reviewed for unrelated changes and scope expansion.
- [ ] `docs/learning/TASK_011.md` records actual implementation and verification.
- [ ] Limitations, skipped checks, and unresolved issues are reported honestly.
- [ ] Developer reviews and explicitly accepts the task.

The agent may report the task as ready for developer review. Only the developer can mark it accepted.
