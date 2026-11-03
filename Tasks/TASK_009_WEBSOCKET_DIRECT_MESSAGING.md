# TASK-009: WebSocket Direct Messaging

**Status:** Not started  
**Task type:** Phase 1 implementation  
**Learning record:** `docs/learning/TASK_009.md`

## Objective

Implement direct-message sending over WebSockets, persist messages transactionally, ACK the sender directly, and notify recipients connected to the same backend instance. Cross-instance recipient routing belongs to TASK-010.

## Hard dependencies

- TASK-002: direct-message schema, constraints, and indexes.
- TASK-005: completed authenticated-user context and auth flow.
- TASK-008: WebSocket gateway, validated event dispatch, and local connection manager.

TASK-007 history retrieval is not a hard dependency.

## Requirements and scope

1. Implement the approved `send_message` WebSocket event using the common envelope:
   ```json
   {
     "type": "send_message",
     "requestId": "uuid",
     "payload": {
       "messageId": "uuid",
       "to": "recipient-user-uuid",
       "content": "message text"
     }
   }
   ```
   Follow the exact event schema in `WEBSOCKET_SPEC.md` if its approved payload field names differ; do not introduce a competing protocol.
2. Derive sender identity exclusively from authenticated socket state. Never trust a client-supplied sender ID.
3. Validate recipient ID and content with Zod. Enforce the approved message length maximum of 4,000 characters and the per-user message-send limit of 30 sends per 60 seconds using Redis-backed shared counters.
4. Authorize the sender/recipient pair with authoritative PostgreSQL checks. Do not use presence or an in-memory cache as message authorization.
5. Persist the message using a short PostgreSQL transaction. Commit before sending the success ACK or any recipient notification.
6. Implement idempotency using the client-generated message ID:
   - A retry with the same ID and same logical request returns the original persisted message result.
   - Reusing the same ID for a different sender/recipient/content request returns `IDEMPOTENCY_CONFLICT`.
   - A duplicate retry must not create a second row or duplicate a recipient notification.
7. Send the success ACK directly to the originating sender socket/gateway. ACK is not published through Redis.
8. Notify the recipient through the local connection manager when the recipient has a socket on the same process. This is a same-instance optimization only; TASK-010 owns cross-instance routing.
9. Do not set `delivered_at` based on presence in this task. Presence and delivery reconciliation are introduced later. Do not claim delivery merely because the recipient is believed to be online.
10. Map invalid payloads, unauthorized targets, rate limits, dependency failures, and idempotency conflicts to the approved WebSocket error contract.
11. Extend the existing `scripts/smoke.js` with WebSocket send, persistence, ACK, same-instance notification, authorization, and idempotency checks.

## ACK and notification responsibilities

- ACK: sent directly from the sender's gateway to the sender's socket after the database transaction commits.
- Recipient notification: sent to the recipient's local socket(s) when connected to this same backend process.
- Redis Pub/Sub is not used in TASK-009.
- Do not publish before commit.
- If no recipient socket exists locally, the message remains persisted; history retrieval is the recovery path.
- If local notification fails after commit, do not roll back or delete the persisted message.

## Acceptance criteria

- [ ] Valid `send_message` persists exactly one direct-message row.
- [ ] Sender identity comes from authenticated connection state.
- [ ] Sender receives the approved success ACK directly after commit.
- [ ] Same-instance recipient receives the approved message notification.
- [ ] A recipient connected to another process is not falsely reported as notified by this task.
- [ ] Invalid payload and unauthorized target are rejected with canonical protocol errors.
- [ ] Message content length is bounded by the approved 4,000-character maximum.
- [ ] Per-user message-send limit is 30 per 60 seconds and uses shared Redis state.
- [ ] Same-ID retry with same request is idempotent; same-ID conflicting request returns `IDEMPOTENCY_CONFLICT`.
- [ ] No duplicate message row or duplicate notification is produced by an idempotent retry.
- [ ] `delivered_at` is not set based on presence or local socket availability.
- [ ] Cumulative smoke checks cover send, persistence, ACK, same-instance notification, and idempotency.

## Plan-first gate

Before changing code, the agent must:

1. Inspect the approved specifications and current repository state.
2. Confirm this task agrees with those specifications.
3. Present concrete acceptance criteria and an implementation plan.
4. Identify expected files, API/database/WebSocket effects, and risks.
5. Wait for explicit developer approval before implementation.

If repository state or approved specifications contradict this task, do not guess or silently modify specifications. Explain the conflict and propose the smallest correction.

## Mandatory Phase 1 verification

Keep verification minimal and derived from this task's acceptance criteria:

- Run relevant syntax/import/startup checks.
- Verify a valid send persists and produces the direct sender ACK.
- Verify a same-instance recipient receives the notification.
- Verify unauthorized recipient, invalid payload, oversize content, and rate-limit rejection.
- Verify idempotent retry and conflicting reuse of a message ID.
- Verify the operation does not set `delivered_at` merely because a local recipient socket exists.
- Run the existing `npm run smoke`.
- Record exact commands and actual results in `docs/learning/TASK_009.md`.
- Do not add a separate persistent smoke script or comprehensive automated test suite.

The only cumulative smoke entry point is `npm run smoke`, backed by `scripts/smoke.js`. Extend that existing script.

## Explicit exclusions

- Do not add `POST /messages`.
- Do not implement Redis cross-instance routing; TASK-010 owns it.
- Do not implement presence-based delivery transitions or reconnect reconciliation; TASK-017 owns those.
- Do not ACK before database commit.
- Do not publish sender ACKs through Pub/Sub.
- Do not authorize message sends from cached membership or presence state.

## Definition of done

- [ ] Implementation matches approved specifications.
- [ ] Acceptance criteria are verified with actual commands/results.
- [ ] Existing cumulative smoke checks pass.
- [ ] Diff is reviewed for unrelated changes and scope expansion.
- [ ] `docs/learning/TASK_009.md` records actual implementation and verification.
- [ ] Limitations, skipped checks, and unresolved issues are reported honestly.
- [ ] Developer reviews and explicitly accepts the task.

The agent may report the task as ready for developer review. Only the developer can mark it accepted.
