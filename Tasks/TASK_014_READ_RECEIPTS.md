# TASK-014: Read Receipts and Read State

**Status:** Not started  
**Task type:** Phase 1 implementation  
**Learning record:** `docs/learning/TASK_014.md`

## Objective

Implement the WebSocket `read_messages` command, database read-state transition, exact success ACK, and post-commit receipt notifications according to `WEBSOCKET_SPEC.md` and `DATABASE.md`.

## Hard dependencies

- TASK-009: direct WebSocket messaging and shared event/ACK infrastructure
- TASK-010: Redis Pub/Sub integration

TASK-014 does not depend on TASK-011, TASK-012, or TASK-013.

## Requirements and scope

1. Implement inbound `read_messages` using the canonical envelope:
   ```json
   {
     "type": "read_messages",
     "requestId": "uuid",
     "payload": {
       "to": "original-sender-user-uuid",
       "messageIds": ["message-uuid"]
     }
   }
   ```
2. Validate the envelope, request ID, `to` UUID, and `messageIds` array with Zod.
3. Accept 1 to 100 unique message IDs. Define/use `READ_IDS_MAX=100`. Reject a list larger than 100 unique IDs with `VALIDATION_ERROR`. Deduplicate IDs before SQL.
4. Derive the recipient identity from the authenticated WebSocket connection. Never accept a client-provided receiver identity.
5. Update only messages satisfying all conditions:
   - ID is in the validated unique request set.
   - `sender_id` equals the validated `to` value.
   - `receiver_id` equals the authenticated user ID.
   - `read_at IS NULL`.
6. Perform the read and delivery transition atomically in one transaction/statement. Set:
   ```sql
   read_at = now(),
   delivered_at = COALESCE(delivered_at, now())
   ```
   This preserves the database invariant `read_at IS NULL OR delivered_at IS NOT NULL`, including when presence-based delivery reconciliation has not yet run.
7. Use a row-locking CTE or equivalent atomic SQL design to capture whether each eligible row was undelivered **before** the update. Do not infer this from client input or from a later query.
8. Use `UPDATE ... RETURNING` as the authoritative source of updated message IDs and their pre-update delivery state. Never echo requested IDs that were not updated.
9. Commit the database transaction before publishing any receipt notifications.
10. For rows newly marked delivered by this read operation (`was_undelivered=true`), publish `delivered_messages` to the original sender.
11. For all rows actually updated by this read operation, publish `read_messages` to the original sender.
12. Both notification ID lists must come only from the database `RETURNING` result. If no rows are updated, send an empty success ACK according to the specified contract, but publish no receipt notification.
13. Group IDs by original sender if the implementation/query is generalized; this command's validated `to` value identifies the expected original sender.
14. The successful ACK is sent directly from the originating WebSocket gateway to the requesting socket, not through Redis. It must use the standard outer WebSocket ACK envelope with the original `requestId` and this exact payload:
    ```json
    {
      "event": "read_messages",
      "status": "ok",
      "messageIds": ["id-actually-updated-by-the-database"]
    }
    ```
15. Receipt notifications are sent only after commit. Redis publication failure after commit must be logged/metered; the database timestamps remain authoritative. V1 has no durable outbox or guaranteed retry.
16. Do not implement presence-dependent delivery reconciliation in this task. That belongs to the later presence/delivery task.
17. Extend the existing cumulative smoke script with valid, duplicate, unauthorized, already-read, and undelivered-to-delivered cases.

## SQL behavior

Use the approved database pattern or an equivalent transactionally correct implementation:

```sql
WITH eligible AS (
  SELECT id, (delivered_at IS NULL) AS was_undelivered
  FROM messages
  WHERE id = ANY($1::uuid[])
    AND sender_id = $2
    AND receiver_id = $3
    AND read_at IS NULL
  FOR UPDATE
),
updated AS (
  UPDATE messages AS m
  SET read_at = now(),
      delivered_at = COALESCE(m.delivered_at, now())
  FROM eligible AS e
  WHERE m.id = e.id
  RETURNING m.id, m.sender_id, e.was_undelivered
)
SELECT id, sender_id, was_undelivered FROM updated;
```

Parameters:

- `$1`: deduplicated requested message UUIDs, maximum 100.
- `$2`: expected original sender (`to` from the validated payload).
- `$3`: authenticated recipient user ID.

The transaction boundary must include this update and commit before notification publication. The exact repository implementation may differ if it preserves row-locking, pre-update delivery-state capture, and the same `RETURNING` semantics.

## Acceptance criteria

- [ ] More than 100 unique IDs is rejected with `VALIDATION_ERROR`.
- [ ] Duplicate IDs are deduplicated before querying.
- [ ] Only messages from `to` to the authenticated recipient with `read_at IS NULL` are eligible.
- [ ] The atomic update sets both `read_at` and `delivered_at = COALESCE(delivered_at, now())`.
- [ ] The database CHECK constraint remains satisfied.
- [ ] Newly delivered IDs are distinguished using locked pre-update database state.
- [ ] ACK contains only IDs returned by the database update.
- [ ] ACK payload exactly matches `{ event, status, messageIds }` contract and is sent directly to the requesting socket.
- [ ] `delivered_messages` is published only for rows that were previously undelivered.
- [ ] `read_messages` is published for all rows newly marked read.
- [ ] Notifications are published only after commit.
- [ ] No notification is published when no row is updated.
- [ ] No presence/reconnect delivery reconciliation is implemented here.
- [ ] Smoke checks cover the read-state transition and important rejected/no-op cases.

## Plan-first gate

Before changing code, the agent must:

1. Inspect approved specs, TASK-009/TASK-010 implementation, and current repository state.
2. Confirm the SQL/transaction semantics and ACK/notification contracts.
3. Present concrete acceptance criteria and an implementation plan.
4. Identify expected files, query shape, transaction boundary, Redis effects, and failure risks.
5. Wait for explicit developer approval before implementation.

If repository state or approved specifications contradict this task, stop and explain the conflict. Do not silently change approved contracts.

## Mandatory Phase 1 verification

Keep verification minimal and task-specific:

- Run relevant syntax/import/startup checks.
- Verify a valid read transition.
- Verify duplicate IDs, an unauthorized sender/receiver combination, and already-read IDs.
- Verify that a previously undelivered row produces both delivery and read notifications, with the correct distinct ID sets.
- Verify notifications occur after commit where the available test setup permits.
- Run `npm run smoke` only if the cumulative runner exists.
- Record exact commands and actual results in `docs/learning/TASK_014.md`.

Do not create a separate persistent smoke runner or comprehensive test suite. Extend only `scripts/smoke.js`.

## Explicit exclusions

- Direct-message send-time and reconnect delivery reconciliation: TASK-017.
- Presence lease lifecycle and sweeper: presence tasks.
- Group delivery/read receipts: not supported in V1.
- Comprehensive Phase 2 tests and Phase 3 DevOps/load tests.

## Definition of done

- [ ] Implementation matches approved specifications.
- [ ] Acceptance criteria are verified with actual commands/results.
- [ ] Existing cumulative smoke checks still pass, where applicable.
- [ ] Diff is reviewed for unrelated changes and scope expansion.
- [ ] `docs/learning/TASK_014.md` records actual implementation and verification.
- [ ] Limitations, skipped checks, and unresolved issues are reported honestly.
- [ ] Developer reviews and explicitly accepts the task.

The agent may report the task as ready for developer review. Only the developer can mark it accepted.
