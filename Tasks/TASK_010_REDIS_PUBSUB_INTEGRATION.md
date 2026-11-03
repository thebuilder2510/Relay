# TASK-010: Redis Pub/Sub Integration

**Status:** Not started  
**Task type:** Phase 1 implementation  
**Learning record:** `docs/learning/TASK_010.md`

## Objective

Route direct-message recipient notifications across backend instances using Redis Pub/Sub while keeping PostgreSQL as the source of truth and sender ACKs local to the originating gateway.

## Hard dependencies

- TASK-009: transactional direct-message persistence and same-instance notification behavior.

## Approved channels and envelope

Use exactly the approved responsibility-specific channels:

- `relay:pubsub:messages`
- `relay:pubsub:presence`
- `relay:pubsub:membership`

TASK-010 implements message notification routing on `relay:pubsub:messages`. Presence and membership channel behavior is implemented by their owning later tasks. Do not implement presence or membership events here.

Every Pub/Sub message uses the shared versioned envelope:

```json
{
  "event": "message.received",
  "version": 1,
  "occurredAt": "2026-11-03T10:30:00.000Z",
  "payload": {}
}
```

The `event` value and `payload` must follow the event-specific contract in `WEBSOCKET_SPEC.md`. Timestamps are ISO 8601 UTC. Routing identifiers belong inside the event-specific payload. Validate the envelope and event-specific payload before dispatch.

## Requirements and scope

1. Create separate Redis publisher and subscriber clients. Do not share a subscribed connection for ordinary commands.
2. Subscribe each backend instance to `relay:pubsub:messages` during startup, before the instance accepts traffic.
3. Publish recipient notification events only after the direct-message transaction has committed.
4. Route each received Pub/Sub event only to recipient sockets connected to the receiving process's local connection manager.
5. Keep sender ACKs on the originating sender gateway. Never publish sender ACKs through Redis.
6. Ensure duplicate/idempotent message retries do not generate duplicate recipient notifications. Preserve the idempotency behavior established in TASK-009.
7. Validate incoming envelopes and event-specific payloads. Safely ignore and log unknown event names or unsupported versions; do not crash the subscriber process on malformed messages.
8. Keep Pub/Sub transient and at-most-once. Do not treat it as a durable queue or source of truth. Clients recover missed notifications through HTTP message history.
9. Do not hold a PostgreSQL transaction open while publishing to Redis.
10. Handle subscriber reconnects safely:
    - Re-establish subscriptions after reconnect.
    - Do not assume missed Pub/Sub messages are replayed.
    - Log and meter subscription/publish failures.
11. Follow the approved Redis failure policy:
    - Redis is required for cross-instance routing and shared rate limits.
    - If Redis cannot initialize, fail startup/readiness as specified and do not accept new WebSocket connections.
    - If a publish fails after DB commit, keep the durable message row, log/record notification failure, and do not claim guaranteed recipient delivery.
    - Do not silently fall back to local-only routing while claiming cross-instance delivery.
12. Extend the existing `scripts/smoke.js` to verify routing across two backend processes/instances where practical.

## Event and routing responsibilities

- Sender ACK: originating gateway → sender socket, directly.
- Recipient notification: originating backend → Redis Pub/Sub → recipient backend subscriber → local recipient socket(s).
- PostgreSQL message row: durable source of truth.
- Pub/Sub event: transient notification hint only.
- HTTP history: recovery mechanism for notifications missed during disconnect or Redis outage.

## Acceptance criteria

- [ ] Publisher and subscriber use separate Redis connections.
- [ ] Each backend instance subscribes to `relay:pubsub:messages` before accepting traffic.
- [ ] A recipient connected to a different backend instance receives the message notification through Pub/Sub.
- [ ] Same-instance recipient routing remains functional.
- [ ] Sender ACK is sent directly by the originating gateway and is not published.
- [ ] Publish occurs only after the message transaction commits.
- [ ] Duplicate message retries do not cause duplicate notification publication.
- [ ] Malformed, unknown, or unsupported Pub/Sub events are safely handled and logged.
- [ ] Subscriber reconnect restores the subscription without assuming replay of missed messages.
- [ ] Redis failure follows the approved readiness/WebSocket policy; no false guarantee or local-only fallback is introduced.
- [ ] Smoke checks verify cross-instance routing where practical.

## Plan-first gate

Before changing code, the agent must:

1. Inspect the approved specifications and current repository state.
2. Confirm this task agrees with those specifications.
3. Present concrete acceptance criteria and an implementation plan.
4. Identify expected files, Redis/WebSocket effects, startup/shutdown effects, and risks.
5. Wait for explicit developer approval before implementation.

If repository state or approved specifications contradict this task, do not guess or silently modify specifications. Explain the conflict and propose the smallest correction.

## Mandatory Phase 1 verification

Keep verification minimal and derived from this task's acceptance criteria:

- Run relevant syntax/import/startup checks.
- Verify publisher/subscriber initialization and subscription readiness.
- Verify a message from instance A reaches a recipient socket on instance B.
- Verify sender ACK remains local to the originating gateway.
- Verify no publish occurs before database commit.
- Verify duplicate retry does not republish.
- Verify malformed/unknown events do not crash the subscriber.
- Verify Redis outage and reconnect behavior at the task's required boundary.
- Run the existing `npm run smoke`; use two backend processes where practical.
- Record exact commands and actual results in `docs/learning/TASK_010.md`.
- Do not add a separate persistent smoke script or comprehensive automated test suite.

The only cumulative smoke entry point is `npm run smoke`, backed by `scripts/smoke.js`. Extend that existing script.

## Explicit exclusions

- Do not replace Pub/Sub with Redis Streams, Kafka, BullMQ, or another broker.
- Do not treat Pub/Sub as durable storage or replayable delivery.
- Do not publish sender ACKs.
- Do not implement presence or membership event handling owned by later tasks.
- Do not implement an outbox or claim atomicity between PostgreSQL commit and Redis publication in V1.

## Definition of done

- [ ] Implementation matches approved specifications.
- [ ] Acceptance criteria are verified with actual commands/results.
- [ ] Existing cumulative smoke checks pass.
- [ ] Diff is reviewed for unrelated changes and scope expansion.
- [ ] `docs/learning/TASK_010.md` records actual implementation and verification.
- [ ] Limitations, skipped checks, and unresolved issues are reported honestly.
- [ ] Developer reviews and explicitly accepts the task.

The agent may report the task as ready for developer review. Only the developer can mark it accepted.
