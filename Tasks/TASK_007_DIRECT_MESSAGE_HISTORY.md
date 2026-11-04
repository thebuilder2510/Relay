# TASK-007: Direct Message History and Cursor Pagination

**Status:** Not started  
**Task type:** Phase 1 implementation  
**Learning record:** `docs/learning/TASK_007.md`

## Objective

Implement REST retrieval of direct-message history. Direct messages are created through WebSocket events, not an HTTP message-creation endpoint.

## Hard dependencies

- TASK-002: direct-message schema and indexes.
- TASK-003: backend foundation, database access, errors, and OpenAPI bootstrap.
- TASK-005: authenticated-user context.
- TASK-006: shared pagination utilities (`encodeCursor`, `decodeCursor`) and user service interface.

## Requirements and scope

1. Implement `GET /api/v1/messages?userId=<uuid>&limit=50&before=<opaque-cursor>` exactly as `API_SPEC.md` defines.
2. Require authentication. Return both directions of the direct conversation between the authenticated user and `userId`.
3. The caller must be one of the two participants. Do not allow retrieval of another pair's history: User C requesting `userId=A` receives only C↔A messages and never A↔B messages. Return `404 NOT_FOUND` when the requested target user does not exist.
4. Implement keyset pagination using `(created_at, id)`:
   - `limit` defaults to `50`, minimum `1`, maximum `100`.
   - `before` is an opaque base64url cursor containing the exact SQL-produced UTC timestamp string with six fractional digits and the message UUID.
   - Query rows newer than neither the cursor nor the ordering boundary: select the newest `limit + 1` rows before the cursor in descending order, trim the extra row to determine `hasMore`, then return the selected page in ascending chronological order.
   - `nextBefore` represents the `(created_at, id)` of the oldest item in the returned page.
   - Do not build cursor timestamps from JavaScript `Date`, `toISOString()`, or millisecond precision.
5. Produce cursor timestamp text in SQL using:
   ```sql
   to_char(created_at AT TIME ZONE 'UTC',
           'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_created_at
   ```
   Keep this cursor-only value separate from the display-facing timestamp.
6. Return the approved response shape:
   - `messages`: `id`, `senderId`, `receiverId`, `content`, `createdAt`, `deliveredAt`, `readAt`.
   - `page`: `limit`, `hasMore`, `nextBefore`.
7. Follow routes → controller → service → repository boundaries. Use parameterized SQL.
8. Document the endpoint in the existing Swagger/OpenAPI specification, including query parameters, authorization, response shape, cursor semantics, and canonical errors.
9. Extend the existing `scripts/smoke.js`.
10. For smoke verification, seed message-history rows directly with SQL because message creation over WebSockets is not implemented until TASK-009. Do not add a production REST send-message endpoint for testing.
11. Include fixtures with timestamps that differ by microseconds and timestamp ties with distinct message IDs. Verify stable ordering and page boundaries across those cases.

## Acceptance criteria

- [ ] `GET /api/v1/messages` requires authentication and a valid `userId`.
- [ ] No `POST /api/v1/messages` endpoint is introduced.
- [ ] Only the two participants can read the conversation history.
- [ ] Both sender-to-recipient directions are returned.
- [ ] Default limit is 50; accepted range is 1–100.
- [ ] Query fetches the newest page before the cursor and returns it chronologically.
- [ ] `hasMore` and `nextBefore` match the `limit + 1` pagination result.
- [ ] Cursor is built from SQL-produced six-digit UTC timestamp text and UUID.
- [ ] Pagination has no duplicates or gaps for stable test data, including microsecond-separated timestamps and timestamp ties.
- [ ] Swagger/OpenAPI documents the endpoint.
- [ ] Smoke checks use explicitly seeded SQL rows and cover authorization, empty history, and pagination.

## Plan-first gate

Before changing code, the agent must:

1. Inspect the approved specifications and current repository state.
2. Confirm this task agrees with those specifications.
3. Present concrete acceptance criteria and an implementation plan.
4. Identify expected files, API/database effects, and risks.
5. Wait for explicit developer approval before implementation.

If repository state or approved specifications contradict this task, do not guess or silently modify specifications. Explain the conflict and propose the smallest correction.

## Mandatory Phase 1 verification

Keep verification minimal and derived from this task's acceptance criteria:

- Run relevant syntax/import/startup checks.
- Verify authorized and unauthorized history access.
- Verify empty history and page boundaries.
- Verify microsecond-separated timestamps and timestamp ties do not cause duplicate/omitted rows across pages.
- Verify malformed cursor and invalid limit handling.
- Run the existing `npm run smoke`.
- Record exact commands and actual results in `docs/learning/TASK_007.md`.
- Do not add a separate persistent smoke script or comprehensive automated test suite.

The only cumulative smoke entry point is `npm run smoke`, backed by `scripts/smoke.js`. Extend that existing script.

## Explicit exclusions

- Do not create a conversations table.
- Do not add a REST message-creation endpoint.
- Do not implement message sending or WebSocket notification behavior; TASK-009 owns those.
- Do not change the approved response ordering or cursor contract.

## Definition of done

- [ ] Implementation matches approved specifications.
- [ ] Acceptance criteria are verified with actual commands/results.
- [ ] Existing cumulative smoke checks pass.
- [ ] Diff is reviewed for unrelated changes and scope expansion.
- [ ] `docs/learning/TASK_007.md` records actual implementation and verification.
- [ ] Limitations, skipped checks, and unresolved issues are reported honestly.
- [ ] Developer reviews and explicitly accepts the task.

The agent may report the task as ready for developer review. Only the developer can mark it accepted.
