# TASK-012: Group Messaging and History

**Status:** Ready for review  
**Task type:** Phase 1 implementation  
**Learning record:** `docs/learning/TASK_012.md`

## Objective

Implement durable group-message sending over WebSockets and authenticated group-message history over REST, following `WEBSOCKET_SPEC.md`, `API_SPEC.md`, and `DATABASE.md`.

## Hard dependencies

- TASK-002: database schema and migrations
- TASK-008: WebSocket gateway foundation
- TASK-010: Redis Pub/Sub integration
- TASK-011: group membership and authorization APIs

TASK-012 does not depend on TASK-007. Group history uses the same cursor-precision contract as direct-message history, but does not require the direct-message history endpoint implementation.

## Requirements and scope

### A. WebSocket group-message command

1. Implement inbound `send_group_message` using the canonical envelope:
   ```json
   {
     "type": "send_group_message",
     "requestId": "uuid",
     "payload": {
       "id": "client-generated-message-uuid",
       "groupId": "group-uuid",
       "content": "Hello group"
     }
   }
   ```
2. Validate the envelope, request ID, UUID fields, and payload with Zod. Enforce the configured message content bound (`MESSAGE_MAX_LENGTH=4000`); normalize content according to the approved message-content rule (trim, reject empty).
3. Derive `sender_id` from the authenticated WebSocket connection. Never accept a client-provided sender identity.
4. Authorize the send using authoritative PostgreSQL membership state for the sender. Membership cache is not authoritative for message sending.
5. Persist the group message in PostgreSQL before publishing any notification.
6. Implement idempotency using the client-generated message ID. On an identical retry (same sender, group, and normalized content), return the existing logical message and do not publish a duplicate notification. Conflicting reuse returns `IDEMPOTENCY_CONFLICT`.
7. Resolve the current recipient membership set from PostgreSQL for fan-out. Do not send the notification back to the sender as a recipient. Route recipient notifications through `relay:pubsub:messages`; each subscriber delivers only to its locally connected sockets.
8. Publish only after the database transaction commits. Redis Pub/Sub is transient and does not provide replay, ordering, or exactly-once delivery. If publish fails after commit, keep the durable message, log/measure the failure, and rely on HTTP history for recovery.
9. Send the successful ACK directly from the originating WebSocket gateway to the sender's local socket. Never route the sender ACK through Redis.
10. Apply the approved message-send rate limit: 30 requests per user per 60 seconds. Enforce the shared limit with Redis using the canonical key `relay:ratelimit:message_send:user:${userId}` shared across direct and group messaging; fail closed with `503 DEPENDENCY_UNAVAILABLE` when Redis is unavailable. Return structured `RATE_LIMITED` errors when exceeded.
11. Group messages do not have delivery/read receipts in V1.

### B. Group history endpoint

12. Implement `GET /api/v1/groups/:groupId/messages`.
13. Require authentication and current group membership. If the group does not exist or the caller is not a member, return the specified concealed `404`.
14. Support `limit` default 50, minimum 1, maximum 100, and optional opaque `before` cursor.
15. Query `limit + 1` rows in descending `(created_at, id)` order, trim the extra row, derive `hasMore` and `nextBefore` from the oldest returned row, then return the page in ascending chronological order.
16. Preserve PostgreSQL microsecond precision. Select:
   ```sql
   to_char(created_at AT TIME ZONE 'UTC',
           'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_created_at
   ```
   Build the cursor from this SQL-produced string and `id`. Never construct the cursor from a JavaScript `Date` or `toISOString()`.
17. Pass the exact cursor timestamp string back unchanged and cast it to `timestamptz` in the query. Use parameterized SQL and the `(created_at, id)` tuple predicate.
18. Avoid N+1 queries and select only fields required by the API response.

### C. Documentation and smoke checks

19. Document the WebSocket `send_group_message` contract and `GET /api/v1/groups/:groupId/messages` in the existing Swagger/OpenAPI documentation. Include cookie authentication for the HTTP endpoint, WS envelope/payload, schemas, ACK/error behavior, pagination, and canonical errors.
20. Extend the single cumulative smoke script with representative authorized group send, rejected non-member send, successful history retrieval, and cursor pagination checks.

## ACK and notification contract

The successful group-send ACK is the standard WebSocket ACK envelope, with the same `requestId` and this payload:

```json
{
  "event": "send_group_message",
  "status": "accepted",
  "messageId": "persisted-message-uuid"
}
```

The ACK confirms that the message was durably inserted or an identical idempotent retry was resolved. It does not confirm recipient delivery or reading.

The recipient notification uses the server-to-client `receive_group_message` event and the approved payload fields (`id`, `groupId`, `groupName`, `from`, `name`, `content`, `createdAt`). Do not invent delivery/read receipt events for group messages.

## Acceptance criteria

- [x] Authorized group messages are persisted and acknowledged.
- [x] Sender identity comes from authenticated socket state.
- [x] Non-members cannot send group messages.
- [x] Identical retries are idempotent and do not republish.
- [x] Conflicting ID reuse returns `IDEMPOTENCY_CONFLICT`.
- [x] PostgreSQL commit occurs before Redis publication.
- [x] Recipient notifications route through Redis Pub/Sub; sender ACK remains local to originating gateway.
- [x] Message-send rate limit uses the approved 30/user/60-second policy.
- [x] Group history requires membership and follows the specified cursor pagination.
- [x] Pagination preserves microsecond precision and chronological response order.
- [x] Group messages do not implement delivery/read receipts.
- [x] Swagger/OpenAPI documents the HTTP and WebSocket contracts.
- [x] Smoke checks cover send, authorization, history, and pagination.

## Plan-first gate

Before changing code, the agent must:

1. Inspect approved specifications and current repository state.
2. Confirm dependencies and event/API/database contracts.
3. Present concrete acceptance criteria and an implementation plan.
4. Identify expected files, SQL/transaction boundaries, Pub/Sub effects, and failure risks.
5. Wait for explicit developer approval before implementation.

If repository state or approved specifications contradict this task, stop and explain the conflict. Do not silently change approved contracts.

## Mandatory Phase 1 verification

Keep verification minimal and task-specific:

- Run relevant syntax/import/startup checks.
- Verify one authorized group send and one rejected non-member send.
- Verify history retrieval and at least one subsequent cursor page.
- Run `npm run smoke` only if the cumulative runner exists.
- Record exact commands and actual results in `docs/learning/TASK_012.md`.
- Do not create a separate persistent smoke runner or comprehensive test suite.

The only cumulative smoke entry point is `npm run smoke`, backed by `scripts/smoke.js` and created in TASK-003. Extend that runner.

## Explicit exclusions

- Group membership management: TASK-011.
- Typing events and membership cache: TASK-013.
- Group delivery/read receipts: not supported in V1.
- Comprehensive Phase 2 tests and Phase 3 DevOps/load tests.

## Definition of done

- [ ] Implementation matches approved specifications.
- [ ] Acceptance criteria are verified with actual commands/results.
- [ ] Existing cumulative smoke checks still pass, where applicable.
- [ ] Diff is reviewed for unrelated changes and scope expansion.
- [ ] `docs/learning/TASK_012.md` records actual implementation and verification.
- [ ] Limitations, skipped checks, and unresolved issues are reported honestly.
- [ ] Developer reviews and explicitly accepts the task.

The agent may report the task as ready for developer review. Only the developer can mark it accepted.
