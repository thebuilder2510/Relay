# Relay V1 WebSocket Specification

## 1. Transport

- Library: `ws`
- WebSocket server shares the Node HTTP server and port with Express.
- Production transport is WSS.
- Suggested endpoint path: `/ws`.
- Protocol payloads are JSON.
- Every event uses a consistent envelope:
```json
{
  "type": "send_message",
  "requestId": "uuid",
  "payload": {}
}
```
- Server responses use the same envelope shape.
- Event names are snake_case, including `online_users`.

## 2. Upgrade authentication and security

Before completing the WebSocket upgrade:
1. Validate request Origin against configured frontend origins.
2. Parse the `token` cookie.
3. Verify JWT signature, expiration, and payload schema.
4. Resolve authenticated user ID.
5. Charge the Redis-backed IP handshake-attempt bucket (30 per IP per 60 seconds) before JWT verification, including failed authentication attempts. Never use an unverified JWT subject as a rate-limit key. After successful JWT signature and claims verification, charge the verified-user bucket (10 per user per 60 seconds).
6. Enforce simultaneous connection limits: 5 per user and 20 per IP.
7. Apply handshake timeout and request-size limits.
8. Accept the upgrade only after all checks pass.

Do not accept JWTs in query parameters. Do not trust a client-provided sender ID. Reject unauthorized upgrades with an appropriate HTTP status when possible; if the socket has already been upgraded, close with documented code `4001` and reason `Unauthorized`.

Validate Origin for WebSocket connections independently of HTTP CORS.

## 3. Connection lifecycle

```mermaid
sequenceDiagram
  participant C as Client
  participant G as WS Gateway
  participant R as Redis
  participant DB as PostgreSQL
  C->>G: HTTP Upgrade + cookie
  G->>G: Origin + JWT + limits
  G-->>C: 101 Switching Protocols
  G->>G: Register local socket
  G->>R: Create expiring connection lease
  G-->>C: online_users snapshot
  G->>DB: Mark pending direct messages delivered
  G->>R: Publish presence transition if first connection
  Note over G,R: Heartbeat refreshes lease TTL
  C-->>G: ping/pong and events
  C->>G: close
  G->>R: Remove this connection lease
  G->>G: Remove local socket
  Note over G,R: offline only if no valid lease remains
```

On connection:
- Register close/error cleanup before asynchronous initialization.
- Add the socket to the local connection manager.
- Create a unique Redis presence lease with TTL.
- Send `online_users` snapshot.
- Mark eligible pending direct messages delivered and publish receipt notifications after commit.
- Start heartbeat and lease refresh.

On close:
- Stop heartbeat.
- Remove this socket from local manager.
- Remove only this connection's Redis lease.
- Publish offline only when no other valid lease remains.

If initialization fails partway through, cleanup every resource already created.

## 4. Presence lease model

A process-local socket map is not global presence. Redis is the cross-instance coordination layer.

Use per-connection leases:
- `connectionId` is unique per WebSocket.
- Each connection lease is represented by a member in `relay:presence:user:<userId>:connections` sorted set, scored by expiry time in Unix milliseconds. A companion `relay:presence:connection:<connectionId>` key stores the user ID and has a TTL.
- `relay:presence:active_users` is a global sorted set whose members are user IDs and whose scores are each user's maximum active connection expiry.
- Heartbeat refreshes the sorted-set expiry score and companion key.
- User online status is true if at least one unexpired connection lease exists.
- Lua scripts atomically add/refresh, remove, and sweep leases, recompute the user's maximum expiry, maintain `active_users`, and detect zero-to-one or one-to-zero transitions.
- Sweeper enumerates expired users through `ZRANGEBYSCORE relay:presence:active_users -inf <now>`; global snapshots enumerate the same index. Do not use keyspace-wide `SCAN` or `KEYS`.
- Every instance runs an expiry sweeper every 15 seconds. The script removes all expired members and emits offline only if no valid lease remains.
- Initial configuration: heartbeat every 25 seconds, lease TTL 75 seconds, sweep every 15 seconds. These are tunable starting values, not hard guarantees.
- A stale connection must not mark a user offline while another valid connection remains.
- A process crash is recovered by lease expiration; a bare increment/decrement counter is not crash-safe.

Heartbeat:
- Use native `ws` ping/pong, not an application-level heartbeat. The server sends a ping every `PRESENCE_HEARTBEAT_INTERVAL_MS=25000`.
- Require the corresponding pong before the next ping deadline; refresh that connection's Redis lease only when its pong is received.
- If the expected pong is missing, terminate/close the socket and run connection-specific lease cleanup. Never refresh a lease merely because a socket object remains registered.
- Keep the canonical lease TTL at 75 seconds and sweeper interval at 15 seconds. These settings remain configurable and should be tuned after observing event-loop delays and Redis latency.

## 5. Event envelope and errors

Inbound:
```json
{
  "type": "event_name",
  "requestId": "uuid",
  "payload": {}
}
```

Outbound:
```json
{
  "type": "ack",
  "requestId": "same-request-id",
  "payload": {
    "event": "send_message",
    "status": "accepted",
    "messageId": "uuid"
  }
}
```

Error:
```json
{
  "type": "error",
  "requestId": "same-request-id",
  "payload": {
    "code": "VALIDATION_ERROR",
    "message": "Invalid event payload"
  }
}
```

Rules:
- `requestId` is required for all client commands, including fire-and-forget events, so errors can be correlated.
- A successful ACK is sent only for `send_message`, `send_group_message`, and `read_messages`.
- `typing`, `stop_typing`, `group_typing`, and `group_stop_typing` are fire-and-forget: no success ACK is sent.
- Fire-and-forget does not mean validation is skipped. Invalid JSON, invalid payloads, unknown events, authorization failures, and rate-limit violations still return structured errors.
- Validate JSON, envelope, event name, payload, and UUIDs.
- Invalid JSON or schema returns a structured error where the socket remains usable.
- Unknown event types return `UNKNOWN_EVENT`.
- Do not expose stack traces or SQL errors.
- Message ACK means the server accepted/persisted the logical message. It does not mean the recipient read it.
- ACKs include the message ID to allow client reconciliation.

## 6. Client-to-server events

### 6.1 `send_message`

```json
{
  "type": "send_message",
  "requestId": "uuid",
  "payload": {
    "id": "client-generated-message-uuid",
    "to": "recipient-user-uuid",
    "content": "Hello"
  }
}
```

Rules:
- Authenticated sender comes from the connection.
- Recipient must exist and differ from sender.
- Content is trimmed, non-empty, and within configured max length.
- Persist before publishing.
- Same ID/sender/recipient/content retry is idempotent and returns existing result without duplicate publication.
- Conflicting reuse of ID returns `IDEMPOTENCY_CONFLICT`.
- After a new message insert commits, if the recipient has at least one valid presence lease, publish `receive_message` through Redis Pub/Sub, regardless of which path wins the delivery-state transition. The originating gateway sends the sender ACK directly on its own socket; Redis Pub/Sub routes every recipient notification, including same-instance recipients, through the subscriber path.
- The send-time and reconnect paths race to update `delivered_at` with `WHERE delivered_at IS NULL RETURNING`. Only the path that actually transitions the row publishes `delivered_messages` to the sender. A duplicate idempotent retry must not publish another `receive_message`. If the recipient is offline, do not publish a live notification; the durable message is recovered through history/reconnect.
- If recipient is offline, leave `delivered_at` null.

ACK:
```json
{
  "type": "ack",
  "requestId": "uuid",
  "payload": {
    "event": "send_message",
    "status": "accepted",
    "messageId": "uuid"
  }
}
```

### 6.2 `typing`

```json
{
  "type": "typing",
  "requestId": "uuid",
  "payload": {"to": "recipient-user-uuid"}
}
```

Validate target, apply rate limit, and forward transient notification to the recipient. Do not persist. This event is fire-and-forget and receives no success ACK.

### 6.3 `stop_typing`

Same payload as `typing`. Forward transient stop notification.

### 6.4 `read_messages`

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

Rules:
- This event is acknowledged after the database update completes. The ACK confirms the read-state transition was processed, not that every requested ID was eligible.
- Accept at most `READ_IDS_MAX=100` unique IDs. Reject larger arrays with `VALIDATION_ERROR`; deduplicate IDs before querying.
- Success ACK shape:
  ```json
  {"event":"read_messages","status":"ok","messageIds":["id-actually-updated-by-the-database"]}
  ```
  `messageIds` contains only IDs returned by `UPDATE ... RETURNING`.
- Authenticated user is the recipient.
- Update only rows whose sender is `to`, receiver is authenticated user, and `read_at IS NULL`.
- Set `delivered_at = COALESCE(delivered_at, now())` in the same SQL update.
- The transaction must distinguish rows that were undelivered before this operation from rows already delivered (for example, with a row-locking CTE and `UPDATE ... RETURNING`).
- After commit, send `delivered_messages` to the original sender for only the newly delivered subset, then send `read_messages` for all rows newly marked read.
- Both ID lists come only from database `RETURNING` results. Never echo the unfiltered client-provided ID list.

### 6.5 `send_group_message`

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

Rules:
- Authenticated sender must be a current group member.
- Persist one group message.
- Idempotency key behavior matches direct messages, scoped to sender/group/content.
- Publish to other current members through Redis Pub/Sub.
- Offline members retrieve history over HTTP.
- No group delivery/read receipts in V1.

ACK includes `messageId`.

### 6.6 `group_typing`

```json
{
  "type": "group_typing",
  "requestId": "uuid",
  "payload": {"groupId": "group-uuid"}
}
```

Verify membership using authoritative membership state for the send operation; a short-lived cache may optimize typing only. The typing cache maps `groupId` to the complete `Set<userId>` of current members and is bounded to 10,000 group entries with a 30-second TTL. Throttle per user/group and notify other current members. This event is fire-and-forget. After any membership/role mutation or group deletion commits, evict the entire group entry locally and publish `membership.invalidated` with `{ groupId }` on `relay:pubsub:membership`; every instance evicts that group entry. If Pub/Sub is unavailable, bypass cache reads and query PostgreSQL. A cache is never the sole authorization source for sending group messages.

### 6.7 `group_stop_typing`

Same payload and authorization rules as `group_typing`. Fire-and-forget; no success ACK.

## 7. Server-to-client events

### 7.1 `online_users`

```json
{
  "type": "online_users",
  "payload": {"users": ["user-uuid"]}
}
```

Sent to a newly connected socket as a snapshot. Snapshot enumerates Redis global `relay:presence:active_users`, not only the current process. Do not use `SCAN` or `KEYS` to build it.

### 7.2 `online` and `offline`

```json
{"type": "online", "payload": {"userId": "uuid"}}
{"type": "offline", "payload": {"userId": "uuid"}}
```

Emit only on global zero-to-one and one-to-zero lease transitions.

### 7.3 `receive_message`

```json
{
  "type": "receive_message",
  "payload": {
    "id": "message-uuid",
    "from": "sender-user-uuid",
    "name": "Alice",
    "content": "Hello",
    "createdAt": "2026-11-02T06:30:00.000Z"
  }
}
```

This is a transient notification. The database row is authoritative.

### 7.4 `receive_group_message`

```json
{
  "type": "receive_group_message",
  "payload": {
    "id": "message-uuid",
    "groupId": "group-uuid",
    "groupName": "Project Team",
    "from": "sender-user-uuid",
    "name": "Alice",
    "content": "Hello team",
    "createdAt": "2026-11-02T06:30:00.000Z"
  }
}
```

Transient notification; history is persisted in PostgreSQL.

### 7.5 `delivered_messages`

```json
{
  "type": "delivered_messages",
  "payload": {"messageIds": ["message-uuid"]}
}
```

Sent to the original sender when delivery state is updated. This notification is transient; `delivered_at` in PostgreSQL is authoritative.

### 7.6 `read_messages`

```json
{
  "type": "read_messages",
  "payload": {"messageIds": ["message-uuid"]}
}
```

Sent to the original sender after successful database update. The database timestamp is authoritative.

### 7.7 Typing notifications

Direct:
```json
{"type": "typing", "payload": {"userId": "uuid"}}
{"type": "stop_typing", "payload": {"userId": "uuid"}}
```

Group:
```json
{"type": "group_typing", "payload": {"groupId": "uuid", "userId": "uuid"}}
{"type": "group_stop_typing", "payload": {"groupId": "uuid", "userId": "uuid"}}
```

Typing events are ephemeral and may be dropped.

## 8. Reconnect and delivery reconciliation

On every newly authenticated connection:
1. Create presence lease.
2. Send the global `online_users` snapshot from the TASK-016 snapshot service after the lease is created. TASK-016 owns snapshot construction and gateway lifecycle wiring.
3. Load pending direct messages for the connected user (`receiver_id = userId AND delivered_at IS NULL`).
3. Update those rows to delivered in a transaction and return IDs grouped by sender.
4. Commit.
5. Publish `delivered_messages` to each sender.
6. Client loads/reconciles conversation history over HTTP.

Do not claim the reconnect process replays message bodies. The history endpoint provides persisted content. If Redis publication fails after commit, no automatic durable retry exists in V1; the persisted timestamp remains correct and clients can reconcile through HTTP.

## 9. Redis Pub/Sub contract

Internal envelope:
```json
{
  "event": "message.created",
  "version": 1,
  "occurredAt": "2026-11-03T10:30:00.000Z",
  "payload": {
    "recipientUserId": "target-user-uuid",
    "message": {}
  }
}
```

Channels: `relay:pubsub:messages` for cross-instance message delivery, `relay:pubsub:presence` for presence coordination, and `relay:pubsub:membership` for membership invalidation. All channels use the same envelope. `occurredAt` is ISO 8601 UTC; event-specific payloads include all routing identifiers. Validate envelope and event-specific payloads. Unknown event names or unsupported versions are safely ignored and logged; malformed known events are rejected and logged.
- Subscribers route to sockets local to that instance.
- Pub/Sub channels are transient.
- Do not assume delivery, ordering, replay, or exactly-once semantics.
- Do not publish before the database transaction commits.
- Duplicate client retry must not produce duplicate publish.

## 10. Rate limits and resource bounds

Apply:
- Max WebSocket frame size.
- Max connections per user and per IP.
- Handshake timeout.
- Handshake-attempt rate limits: 10/user and 30/IP per 60 seconds, before upgrade; failed attempts count in the IP bucket.
- Heartbeat timeout.
- Per-user message-send rate limit.
- Per-user direct typing rate limit.
- Per-user/group typing rate limit.
- Bounded `messageIds` array size.
- Max message content length.
- Max group size and fan-out policy.

Use Redis-backed shared rate limits where cross-instance enforcement is required. Return structured `RATE_LIMITED` errors and close abusive connections according to a documented policy.

## 11. Failure behavior

| Scenario | Behavior |
|---|---|
| Invalid cookie/JWT | Reject upgrade or close `4001` |
| Untrusted Origin | Reject upgrade |
| Invalid JSON | Structured `INVALID_JSON` error |
| Invalid schema | Structured `VALIDATION_ERROR` |
| Unknown event | Structured `UNKNOWN_EVENT` |
| Recipient missing | `NOT_FOUND` error; no message insert |
| Sender sends to self | `VALIDATION_ERROR` |
| Group sender is not member | `FORBIDDEN` |
| Duplicate ID, identical logical message | Idempotent ACK, no duplicate publish |
| Duplicate ID, different payload | `IDEMPOTENCY_CONFLICT` |
| PostgreSQL write fails | Error; never ACK accepted |
| Redis publish fails after commit | Message remains persisted; log failure; history is recovery path |
| Redis unavailable for presence | Do not claim global presence correctness; fail readiness or reject new WS connections per configured policy |
| Process crashes | Socket closes; Redis leases expire; stale online state is cleaned |
| Client reconnects | Re-authenticate, recreate lease, reconcile receipts, reload history |

## 12. V1 guarantees and non-guarantees

V1 guarantees:
- Durable message rows after successful database commit.
- Idempotent retry behavior for client-generated message IDs.
- Server-side authorization for message/group actions.
- Presence derived from expiring connection leases.
- Direct delivery/read timestamps persisted in PostgreSQL.

V1 does not guarantee:
- Exactly-once network delivery.
- Durable Pub/Sub notifications.
- Automatic retry of failed Redis publications.
- Replay of every missed WebSocket event.
- Group delivery/read receipts.
- Proof that a recipient rendered or read a message merely because `delivered_at` is set.


## 13. ACK policy summary

| Client event | Success ACK? | Reason |
|---|---|---|
| `send_message` | Yes | Confirms durable message insert or idempotent retry resolution |
| `send_group_message` | Yes | Confirms durable group message insert or idempotent retry resolution |
| `read_messages` | Yes | Confirms database read-state processing |
| `typing` | No | Transient hint |
| `stop_typing` | No | Transient hint |
| `group_typing` | No | Transient hint |
| `group_stop_typing` | No | Transient hint |

All events still receive structured errors when parsing, validation, authorization, or rate limiting fails. A successful message ACK is sent directly from the same WebSocket gateway that received the command to that sender's local socket. It is never routed through Redis Pub/Sub. Redis is used to route notifications to recipient instances.

## 14. Presence expiry and membership cache invalidation

TASK-016 owns the periodic presence sweeper and publication of `offline` only when the last valid lease disappears. TASK-015 owns lease lifecycle and atomic global-index maintenance. Concurrent sweepers are safe because cleanup and transition detection happen in Lua.

Group membership cache invalidation:
1. Each bounded cache entry maps one `groupId` to the complete `Set<userId>` of current members.
2. Commit the membership/role change or group deletion in PostgreSQL.
3. Immediately evict the entire affected group entry in the mutating instance.
4. Publish `membership.invalidated` on `relay:pubsub:membership` using the shared versioned envelope and `{ groupId }` payload.
5. Every instance evicts that group entry on receipt. Cache is bounded to 10,000 group entries and 30 seconds TTL, and is used only for typing checks.
5. If Pub/Sub is unavailable, disable cache reads and query PostgreSQL. Clear the local cache before resuming cache reads after reconnect. Log and meter publish failures.
6. Message authorization always checks PostgreSQL.


## 15. Direct-message delivery race handling

For a newly inserted direct message:
1. Commit the message row.
2. Re-check recipient presence after commit.
3. If an active lease exists, publish `receive_message` through Redis Pub/Sub, regardless of whether this path wins the delivery-state transition.
4. Attempt `UPDATE ... WHERE id = $id AND delivered_at IS NULL RETURNING ...`; publish `delivered_messages` only if this path actually updated the row.
5. The reconnect path follows the same conditional delivery transition after creating its lease. Whichever path wins emits the delivery receipt, but neither path suppresses a live `receive_message` solely because the other path won. Duplicate idempotent retries do not republish receive notifications.

The reconnect flow creates its presence lease before querying and updating pending messages. These two paths close the race where a connection's initial pending-message query runs before the sender's message commit while the sender's earlier presence check ran before the connection existed. Both paths use the conditional update so only one emits the delivery transition. Redis Pub/Sub failure after the database transition remains a documented transient-notification limitation.

## 16. Global presence index

TASK-015 owns atomic lease lifecycle and maintenance of the global index. TASK-016 owns sweeping, online snapshots, and online/offline event publication; TASK-016 must not create a second index. TASK-015 returns transition information but does not publish presence events.

The global sorted set `relay:presence:active_users` is mandatory. Its score is the maximum expiry among a user's valid connection leases. Every presence Lua script that changes a user's leases must update this global index atomically. Expiry sweeps enumerate users whose global score is at or before `now`, prune that user's expired connection members, recompute its maximum expiry, and remove it from the global index only when no valid lease remains. The online snapshot reads this index. No keyspace-wide `SCAN` or `KEYS`.

## 17. JWT expiry and socket lifecycle

V1 JWT lifetime is `24h`; V1 has no refresh-token flow. During handshake, store the verified JWT `exp` in connection state and schedule socket closure at that expiry. Close with application code `4001` and reason `AUTH_EXPIRED`. Clear the expiry timer on all close/error/initialization-failure paths. The client must re-authenticate before reconnecting after expiry.


## 18. Finalized Redis and rate-limit contract

### Shared Pub/Sub envelope and channels

Every Redis Pub/Sub message uses:
```json
{
  "event": "membership.invalidated",
  "version": 1,
  "occurredAt": "2026-11-03T10:30:00.000Z",
  "payload": { "groupId": "uuid" }
}
```
`occurredAt` is an ISO 8601 UTC timestamp. Channel ownership is fixed: `relay:pubsub:messages`, `relay:pubsub:presence`, and `relay:pubsub:membership`. Event payloads must include recipient/group/user routing identifiers needed by subscribers. PostgreSQL remains authoritative; Redis Pub/Sub is transient, with no replay or exactly-once guarantee.

### Presence configuration and ownership

Use only `PRESENCE_HEARTBEAT_INTERVAL_MS=25000`, `PRESENCE_LEASE_TTL_SECONDS=75`, and `PRESENCE_SWEEP_INTERVAL_MS=15000`. TASK-015 atomically maintains per-user connection leases, companion connection keys, the global `relay:presence:active_users` index, and transition detection. TASK-016 sweeps expired users, builds global snapshots, and publishes online/offline events. TASK-015 must not publish presence events; TASK-016 must not reimplement the global index.

### Handshake limits

Before HTTP upgrade, charge the IP bucket (30 attempts per IP per 60 seconds) through Redis, including failed authentication attempts. Never use an unverified JWT subject as a user rate-limit key. Verify JWT signature and claims first; only then charge the user bucket (10 attempts per verified user per 60 seconds). Reject over-limit handshakes with HTTP `429`; reject with HTTP `503` if Redis is unavailable. These attempt limits are separate from 5 simultaneous connections per user and 20 per IP.

### Membership cache outage behavior

The local cache has `MEMBERSHIP_CACHE_TTL_MS=30000` and `MEMBERSHIP_CACHE_MAX_ENTRIES=10000`. Cache only typing membership checks. On membership mutation, commit PostgreSQL, invalidate locally, then publish invalidation. On Pub/Sub outage, bypass cache and query PostgreSQL; clear cache before reads resume after reconnect. Failed publish is logged and metered. Message send authorization always queries PostgreSQL.
