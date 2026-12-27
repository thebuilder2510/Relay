# TASK-009: WebSocket Direct Messaging

**Status:** Completed  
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
       "id": "client-generated-message-uuid",
       "to": "recipient-user-uuid",
       "content": "message text"
     }
   }
   ```
   Use `id` as the only inbound message ID field. Use `.strict()` on the schema to reject unknown properties; payloads supplying extra fields or both `id` and `messageId` must return `VALIDATION_ERROR`. Outbound ACK continues using `messageId`.
2. Derive sender identity exclusively from authenticated socket state. Never trust a client-supplied sender ID.
3. Validate recipient ID and content with Zod. Do not silently trim content before persistence; reject empty and whitespace-only content while preserving valid original content. Count Unicode characters consistently between Zod and PostgreSQL (`[...content].length <= 4000`). Enforce the per-user message-send limit of 30 sends per 60 seconds using Redis-backed shared counters.
4. Authorize the sender/recipient pair with authoritative PostgreSQL checks (`usersService.getById(to)` and `to !== senderId`). Do not use presence or an in-memory cache as message authorization.
5. Persist the message using a short PostgreSQL operation owned by the repository. Commit before sending the success ACK or any recipient notification. On database failure, return structured `INTERNAL_ERROR` and send no ACK or notification.
6. Implement atomic PostgreSQL idempotency in the repository using `INSERT ... ON CONFLICT (id) DO NOTHING RETURNING ...`:
   - If a row is returned, it is a newly persisted message.
   - If no row is returned, retrieve the existing message and compare `sender_id`, `receiver_id`, and `content`.
   - Return idempotent success if they match; return `IDEMPOTENCY_CONFLICT` if they differ.
   - Concurrent simultaneous requests with the same message ID must not produce an unhandled unique-constraint error.
   - A duplicate retry must not create a second row or duplicate a recipient notification.
7. Send the success ACK directly to the originating sender socket/gateway if `readyState === WebSocket.OPEN`. Handle ACK delivery failure independently; recipient notification must proceed even if the sender has disconnected or ACK delivery fails.
8. Notify the recipient through the local connection manager when the recipient has a socket on the same process whose `readyState === WebSocket.OPEN`. Best-effort delivery; notification failure must not invalidate persisted message.
9. Construct recipient notification `{ id, from, name, content, createdAt }` obtaining sender display name from authenticated connection metadata, without passing `senderName` into the domain service. If display name lookup fails after persistence, log warning and use safe fallback name without invalidating the message.
10. Do not set `delivered_at` based on presence in this task. Presence and delivery reconciliation are introduced later. Do not claim delivery merely because the recipient is believed to be online.
11. Map invalid payloads, unauthorized targets, rate limits, dependency failures, and idempotency conflicts to the approved WebSocket error contract.
12. Extend the existing `scripts/smoke.js` with WebSocket send, persistence, ACK, same-instance notification, authorization, idempotency (including concurrent identical and conflicting requests), and resilience checks.

## ACK and notification responsibilities

- ACK: sent directly from the sender's gateway to the sender's socket after the database transaction commits if the socket remains open. ACK delivery failure is handled independently.
- Recipient notification: sent to the recipient's local socket(s) when connected to this same backend process whose `readyState === WebSocket.OPEN`. Recipient notification proceeds even if sender disconnected after DB persistence.
- Redis Pub/Sub is not used in TASK-009.
- Do not publish before commit.
- If no recipient socket exists locally, the message remains persisted; history retrieval is the recovery path.
- If local notification fails after commit, do not roll back or delete the persisted message.

## Acceptance criteria

- [x] Valid `send_message` persists exactly one direct-message row using atomic `ON CONFLICT (id) DO NOTHING`.
- [x] Strict Zod payload validation (`.strict()`) rejects unknown fields, including payloads containing both `id` and `messageId`, with `VALIDATION_ERROR`.
- [x] Content is not silently trimmed; whitespace-only or empty content is rejected; original valid content is preserved.
- [x] Unicode character length is accurately bounded by 4,000 code points.
- [x] Sender identity comes strictly from authenticated connection state.
- [x] Sender receives the approved success ACK directly after commit (`{ type: "ack", requestId, payload: { event: "send_message", status: "accepted", messageId } }`) if socket remains open.
- [x] Recipient notification is independent of sender ACK delivery; sender disconnect after DB persistence does not prevent recipient notification or crash the process.
- [x] Same-instance recipient receives the approved message notification (`receive_message`) sent only to sockets with `readyState === WebSocket.OPEN`.
- [x] Sender display name is derived from authenticated connection metadata without being passed to the service layer; display name lookup failure uses safe fallback without invalidating message.
- [x] A recipient connected to another process is not falsely reported as notified by this task.
- [x] Invalid payload and unauthorized/nonexistent target are rejected with canonical protocol errors.
- [x] Per-user message-send limit is 30 per 60 seconds and uses shared Redis state.
- [x] Same-ID retry with identical request returns idempotent success without duplicate row or notification.
- [x] Same-ID conflicting request returns `IDEMPOTENCY_CONFLICT`.
- [x] Concurrent requests with same ID (both identical and conflicting) complete without unhandled unique-constraint errors.
- [x] Database persistence failure results in structured `INTERNAL_ERROR` and sends no ACK or notification.
- [x] Recipient notification failure or disconnect does not invalidate a committed message.
- [x] `delivered_at` is not set based on presence or local socket availability.
- [x] Cumulative smoke checks cover send, persistence, ACK, same-instance notification, idempotency, concurrency, strict payload, and deterministic disconnect resilience.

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

- Run relevant syntax/import/startup checks (`node --check`).
- Verify valid send persists and produces direct sender ACK with `messageId`.
- Verify same-instance recipient receives `receive_message` notification.
- Verify multiple recipient sockets all receive the notification.
- Verify Unicode content handling (multi-byte emojis preserved, 4,000 character limit, whitespace rejection, leading/trailing space preservation).
- Verify strict Zod payload validation rejects unexpected fields and ambiguous payloads containing both `id` and `messageId` with `VALIDATION_ERROR`.
- Verify unauthorized recipient (self-send and nonexistent target).
- Verify invalid payload rejected with `VALIDATION_ERROR`.
- Verify per-user rate limit (30 per 60s) fails with `RATE_LIMITED`.
- Verify atomic idempotency on sequential retry.
- Verify concurrent idempotency: simultaneous identical sends and simultaneous conflicting sends.
- Verify resilience: sender disconnect after persistence before ACK (message persisted, recipient notified, no exception), recipient disconnect during notification, database persistence failure, display-name lookup failure uses safe fallback.
- Verify `delivered_at` remains null.
- Run cumulative smoke suite (`npm run smoke`).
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

- [x] Implementation matches approved specifications.
- [x] Acceptance criteria are verified with actual commands/results.
- [x] Existing cumulative smoke checks pass.
- [x] Diff is reviewed for unrelated changes and scope expansion.
- [x] `docs/learning/TASK_009.md` records actual implementation and verification.
- [x] Limitations, skipped checks, and unresolved issues are reported honestly.
- [x] Developer reviews and explicitly accepts the task.

The agent may report the task as ready for developer review. Only the developer can mark it accepted.
