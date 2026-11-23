# Relay V1 Project Specification

**Status:** V1 implementation contract  
**Architecture:** Modular monolith  
**Backend:** Node.js, Express.js, JavaScript ES Modules  
**Database:** PostgreSQL via `pg` and raw SQL  
**Realtime:** `ws` WebSocket server + Redis Pub/Sub and presence

## 1. Product objective

Relay V1 is a real-time messaging application supporting authenticated users, direct conversations, groups, message history, delivery/read receipts for direct messages, typing indicators, and online presence.

V1 is a deliberately bounded engineering project. It prioritizes correct state transitions, clear module boundaries, persistence, security, and observable behavior over premature distributed-system complexity.

## 2. V1 scope

### 2.1 Included

- Sign up, sign in, sign out, and current-user retrieval.
- Cookie-based JWT authentication for HTTP and WebSocket connections.
- User directory excluding the authenticated user.
- Direct message persistence and chronological conversation history.
- Persistent direct conversations endpoint (`GET /api/v1/conversations`) exposing latest message and keyset pagination.
- Direct message delivery state: pending (`delivered_at IS NULL`) or delivered.
- Direct message read state: unread (`read_at IS NULL`) or read.
- Client-generated UUID message identifiers and idempotent send retries.
- Group creation, member management (including self-leave), roles (`ADMIN`, `MEMBER`), and group history.
- Group messages persisted once and delivered to currently connected members through Redis Pub/Sub.
- Direct and group typing indicators.
- Multi-device presence across backend instances.
- Reconnect processing for pending direct-message delivery receipts.
- Input validation with Zod, structured logging with Pino, API documentation with OpenAPI/Swagger.
- Docker-based local development and SQL migrations.
- Security controls described in this specification.

### 2.2 Explicitly out of scope

- Message editing, deletion, reactions, attachments, voice/video calls.
- Group delivery receipts and group read receipts.
- Durable WebSocket event replay or exactly-once delivery.
- Redis Streams, BullMQ, a separate message broker, or an outbox in V1.
- Microservices, Kubernetes, service mesh, CDN, or load balancers.
- Advanced search and retention policies. Basic cursor pagination for direct and group message history is included in V1.
- Multi-tenant organizations and enterprise administration.
- End-to-end encryption. TLS protects transport; message content is stored server-side.
- JWT revocation/blacklisting. Logout clears the browser cookie but does not revoke an already-issued JWT or forcibly terminate an existing socket.

## 3. Actors and authorization

- **Unauthenticated visitor:** can sign up and sign in.
- **Authenticated user:** can view the user directory, manage their own session, send direct messages, and participate in groups they belong to.
- **Group admin:** can manage group membership and roles according to the rules below.
- **Group member:** can read group history and send group messages/typing events.

The authenticated user ID must come from the verified JWT, never from a client-supplied sender ID.

## 4. Authentication and identity

### 4.1 Account identity

- `number` is the account's unique phone-number identifier.
- Accept user-entered formatting, but parse and normalize server-side before database lookup or insert.
- Store the canonical number in E.164 format.
- Enforce uniqueness on the normalized value in PostgreSQL.
- Accept international phone numbers without a country allowlist. Require valid E.164 numbers with a leading `+` and valid country code. Validate with a maintained phone-number parsing library, reject invalid or impossible numbers, and store the normalized E.164 value. Do not normalize with regex or ad-hoc string stripping.

### 4.2 Passwords and tokens

- Passwords must contain 12 to 128 characters. Do not impose uppercase/lowercase/digit/symbol composition rules. Allow spaces and Unicode. Never trim or otherwise silently modify a password before hashing or verification. Hash passwords with Argon2id.
- Never log passwords, password hashes, JWTs, cookie values, or message content.
- JWT payload contains the user ID and only the claims required for authentication.
- Use an explicit expiration.
- Set the authentication cookie `HttpOnly`, `Secure` in production, and `SameSite=Lax` where the deployment allows it.
- If cross-site cookies require `SameSite=None`, require `Secure` and enforce strict Origin/CSRF checks on state-changing HTTP requests.
- WebSocket upgrade requests must validate the Origin against the configured allowlist and verify the cookie JWT before accepting the connection.
- Logout clears the cookie. It does not revoke a copied JWT or already-open WebSocket in V1; document that limitation.

## 5. Messaging rules

### 5.1 Direct messages

- Only authenticated users can send messages.
- Sender ID is taken from the authenticated socket.
- Recipient must exist.
- A user cannot send a direct message to themselves.
- Content is trimmed, non-empty, and subject to a configured maximum length.
- Every message ID is a client-generated UUID.
- A successful first send persists one row.
- Retry semantics:
  - Same message ID + same sender + same recipient + same normalized content: return the original successful result; do not insert a second row or publish a second `receive_message`.
  - Same message ID with a different sender, recipient, or content: reject with a conflict.
- Database persistence is the source of truth. Redis Pub/Sub is only a transient notification mechanism.
- If persistence succeeds but Redis publication fails, the message remains stored. Log the publication failure. Do not pretend the recipient received it. The client can recover message content from HTTP history.
- `delivered_at` means the server has observed the recipient as connected and has processed the delivery transition. It does not prove the recipient read or rendered the message.
- `read_at` means the recipient explicitly reported the message as read.

### 5.2 Delivery lifecycle

```text
CREATED
  ├─ recipient not online -> delivered_at = NULL
  │      └─ recipient reconnects -> mark delivered, notify sender
  └─ recipient online -> persist delivered_at, publish receive event
```

On successful authenticated WebSocket connection, process the recipient's pending direct messages in a database transaction or bounded batches:
1. Select eligible messages for that receiver where `delivered_at IS NULL`.
2. Set `delivered_at` once.
3. Collect only rows actually updated, grouped by sender.
4. Commit.
5. Publish `delivered_messages` notifications to the relevant senders.

A failed Pub/Sub notification does not roll back the persisted delivery timestamp. Since V1 has no durable outbox, clients must reconcile receipt state through history or a refresh.

### 5.3 Read receipts

- Only the recipient can mark a direct message read.
- The update predicate must include message IDs, authenticated receiver ID, expected sender ID, and `read_at IS NULL`.
- Set `delivered_at = COALESCE(delivered_at, now())` in the same update. If this read operation changes a row from undelivered to delivered, notify the sender with `delivered_messages` for that newly transitioned subset. Then notify the sender with `read_messages` for all rows actually marked read. Both ID lists must come from database `UPDATE ... RETURNING`, never the untrusted input list.
- Group read receipts are not part of V1.

### 5.4 Direct conversations

- Direct conversations persist participant pairs and expose the latest message metadata for fast cross-device retrieval via `GET /api/v1/conversations`.
- Canonical participant ordering (`user1_id < user2_id`) ensures exactly one conversation row exists per participant pair.
- Atomic persistence: message insertion and conversation metadata upsert occur within the same PostgreSQL transaction.
- Monotonic update condition prevents concurrent or out-of-order older messages from replacing newer conversation metadata.
- Idempotent duplicate message transmissions do not modify conversation metadata.
- Keyset pagination (`last_message_at DESC, id DESC`) provides deterministic pagination over unchanged data. When active conversations receive new messages, they move to the top of the ordering key.

### 5.5 Group messages

- Sender must be a current member.
- Group message ID is a client-generated UUID with the same retry/collision rule as direct messages, scoped to the message's sender, group, and content.
- Persist the group message before publishing notifications.
- A group message is stored once, not once per member.
- Publish `receive_group_message` to each current member except the sender.
- Offline members retrieve history later; V1 does not replay missed group WebSocket events or track group delivery state.

## 6. Group membership and admin invariants

- Every group has at least one admin while it exists.
- The last admin cannot leave, be removed, or be demoted.
- A request for the last admin to leave, be removed, or be demoted returns `409 CONFLICT`. The admin must promote another current member through a separate, committed request first. The last admin may explicitly delete the group.
- Group deletion is a separate authorized operation and is not an implicit consequence of the last admin leaving. Delete transactionally; the existing membership/message foreign keys cascade. After commit, invalidate the entire group membership-cache entry locally and publish a group-level invalidation.
- Membership and role changes must be transactionally enforced to prevent concurrent requests from removing all admins.
- A non-member target in a remove-member operation returns `404`.
- An authenticated caller lacking permission returns `403`.
- A request that would violate the last-admin invariant returns `409`.

## 7. Presence and typing

### 7.1 Presence

- Presence is global across all backend instances.
- A process-local socket map is used only by Redis Pub/Sub subscriber callbacks to deliver recipient notifications to sockets owned by that process. All recipient notifications, including same-instance recipients, must use the Pub/Sub path; sender ACKs remain direct to the originating socket.
- Redis tracks expiring per-connection leases, not just a process-local user map or a bare counter.
- Each connection has a unique connection ID and a TTL refreshed by heartbeat.
- A user is online while at least one valid connection lease exists.
- `online` is emitted only on transition from zero valid leases to one.
- `offline` is emitted only when the last valid lease expires or is explicitly removed.
- Disconnect cleanup must remove only that connection's lease.
- Expired leases must be cleaned safely. Use atomic Redis scripts or equivalent atomic operations so concurrent connect/close/expiry operations cannot produce false offline transitions.
- A counter alone is insufficient because a crashed process cannot decrement it. If a counter is used as an optimization, leases/TTL remain the source of truth.

### 7.2 Typing

- Typing events are transient and are not persisted.
- Direct typing is sent only to the target user.
- Group typing is sent only to other current group members.
- Rate-limit and throttle typing events per user and target/group.
- Avoid a database membership query for every keystroke. Use a short-lived membership cache with explicit invalidation on membership changes, or an equivalent bounded strategy. Authorization must not rely indefinitely on stale membership data.

## 8. WebSocket protocol requirements

- Library: `ws`.
- HTTP and WebSocket share one Node HTTP server and port.
- Authentication occurs during the HTTP upgrade before the connection is accepted.
- Validate Origin, cookie, JWT, payload size, JSON shape, event type, and per-event authorization.
- Use snake_case event names consistently, including `online_users`.
- Acknowledged events: `send_message`, `send_group_message`, and `read_messages`. Fire-and-forget events: `typing`, `stop_typing`, `group_typing`, and `group_stop_typing`. Invalid fire-and-forget events still receive structured errors.
- Unknown event types and invalid payloads return a structured validation error; do not silently ignore malformed client messages.
- Enforce connection limits, payload-size limits, heartbeat timeout, and event rate limits.
- Close unauthorized connections with a documented close code.
- Redis Pub/Sub messages are transient and may be lost. PostgreSQL history is the recovery mechanism for persisted messages.

## 9. HTTP API requirements

- Use `/api/v1` as the API prefix.
- Use thin routes and controllers. Business logic belongs in services; SQL belongs in repositories.
- Validate body, params, and query with Zod.
- Use consistent JSON error envelopes and HTTP status codes.
- Use `DELETE /api/v1/groups/:groupId/members/:userId` for removing a member; do not depend on a JSON body for DELETE.
- State-changing cookie-authenticated routes must validate Origin/CSRF protections.
- Rate-limit signup and signin. Apply shared Redis-backed limits where multiple instances must share a limit.
- Document all endpoints and error responses in OpenAPI.

## 10. Data and integrity requirements

- PostgreSQL is the source of truth.
- Use explicit SQL migrations, applied once and tracked in a migrations table.
- Use foreign keys, unique constraints, check constraints, and indexes that match actual access patterns.
- Use UTC timestamps (`timestamptz`).
- Store UUID identifiers as PostgreSQL `uuid`.
- Enforce non-empty trimmed message content and prevent self-directed direct messages at the database layer.
- Preserve referential integrity and define delete behavior deliberately.

## 11. Operational requirements

- Docker Compose runs backend, PostgreSQL, and Redis for local development; frontend may be included as a separate service.
- Secrets come from environment configuration locally and a managed secret store in deployed environments.
- Pino logs structured operational events with request/connection correlation IDs.
- Never log secrets or message bodies.
- Provide liveness and dependency-readiness checks separately.
- Gracefully close HTTP, WebSocket, PostgreSQL pool, and Redis clients on shutdown.
- V1 deployment and observability work includes CI/CD, metrics, Prometheus, Grafana, and production load/failure testing as a later delivery phase.

## 12. Definition of done

V1 is complete when:
- All documented HTTP routes and WebSocket events are implemented.
- Auth, ownership, membership, and last-admin rules are enforced server-side.
- Direct and group messages persist correctly.
- Duplicate message retries are idempotent and collisions are rejected.
- Reconnect delivery updates only eligible pending direct messages.
- Presence remains correct with multiple sockets, multiple backend instances, disconnects, and crashed connections whose leases expire.
- Redis publication failure does not corrupt persisted message state.
- Migrations can build a clean database from zero.
- Unit and integration tests cover business invariants and failure paths.
- Docker-based local setup is reproducible.
- API and WebSocket contracts match implementation.


## 13. V1 configuration contract

These are starting values, not universal performance guarantees. Keep them centralized in `config/env.js`, validate them at startup, expose documented environment variables, and tune only after measurement.

| Setting | V1 default |
|---|---:|
| `PORT` | `5000` |
| `API_PREFIX` | `/api/v1` |
| `DB_POOL_MAX` | `10` |
| `DB_CONNECTION_TIMEOUT_MS` | `5000` |
| `REDIS_CONNECT_TIMEOUT_MS` | `5000` |
| `JWT_EXPIRES_IN` | `24h` |
| `ARGON2_MEMORY_KB` | `19456` |
| `ARGON2_TIME_COST` | `2` |
| `ARGON2_PARALLELISM` | `1` |
| `WS_PATH` | `/ws` |
| `WS_MAX_FRAME_BYTES` | `65536` (64 KiB) |
| `WS_MAX_CONNECTIONS_PER_USER` | `5` |
| `WS_MAX_CONNECTIONS_PER_IP` | `20` |
| `WS_HANDSHAKE_TIMEOUT_MS` | `10000` |
| `TRUST_PROXY` | `false` |
| `MEMBERSHIP_CACHE_TTL_MS` | `30000` |
| `MEMBERSHIP_CACHE_MAX_ENTRIES` | `10000` |
| `PRESENCE_HEARTBEAT_INTERVAL_MS` | `25000` |
| `PRESENCE_LEASE_TTL_SECONDS` | `75` |
| `PRESENCE_SWEEP_INTERVAL_MS` | `15000` |
| `MESSAGE_MAX_LENGTH` | `4000` characters |
| `MESSAGE_HISTORY_DEFAULT_LIMIT` | `50` |
| `MESSAGE_HISTORY_MAX_LIMIT` | `100` |
| `READ_IDS_MAX` | `100` message IDs per `read_messages` event |
| `GROUP_MAX_MEMBERS` | `100` |
| Signup | `5` requests / `900` seconds / IP and independently `5` / `900` seconds / normalized E.164 identifier |
| Signin | `10` requests / `900` seconds / IP and independently `10` / `900` seconds / normalized E.164 identifier |
| Authenticated HTTP mutations | `60` / `60` seconds / authenticated user and independently `120` / `60` seconds / IP |
| WebSocket handshake attempts | `10` / `60` seconds / authenticated user and independently `30` / `60` seconds / IP |
| Message send | `30` requests / `60` seconds / user |
| Typing | `5` requests / `1` second / user / target or group |

Argon2id values must be benchmarked on deployment hardware. The database message-content CHECK constraint is fixed to the V1 contract of 1 to 4,000 trimmed characters; keep application validation synchronized with it.

### 13.1 Environment example

```env
NODE_ENV=development
PORT=5000
API_PREFIX=/api/v1
DATABASE_URL=postgresql://relay:relay_password@postgres:5432/relay
DB_POOL_MAX=10
DB_CONNECTION_TIMEOUT_MS=5000
REDIS_URL=redis://redis:6379
REDIS_CONNECT_TIMEOUT_MS=5000
JWT_SECRET=replace_with_long_random_secret
JWT_EXPIRES_IN=24h
COOKIE_NAME=token
COOKIE_SECURE=false
COOKIE_SAME_SITE=lax
FRONTEND_ORIGIN=http://localhost:5173
TRUSTED_ORIGINS=http://localhost:5173
ARGON2_MEMORY_KB=19456
ARGON2_TIME_COST=2
ARGON2_PARALLELISM=1
WS_PATH=/ws
WS_MAX_FRAME_BYTES=65536
WS_MAX_CONNECTIONS_PER_USER=5
WS_MAX_CONNECTIONS_PER_IP=20
WS_HANDSHAKE_TIMEOUT_MS=10000
PRESENCE_HEARTBEAT_INTERVAL_MS=25000
PRESENCE_LEASE_TTL_SECONDS=75
PRESENCE_SWEEP_INTERVAL_MS=15000
MESSAGE_MAX_LENGTH=4000
MESSAGE_HISTORY_DEFAULT_LIMIT=50
MESSAGE_HISTORY_MAX_LIMIT=100
GROUP_MAX_MEMBERS=100
SIGNUP_MAX_REQUESTS=5
SIGNUP_WINDOW_SECONDS=900
SIGNIN_MAX_REQUESTS=10
SIGNIN_WINDOW_SECONDS=900
AUTH_MUTATION_USER_MAX_REQUESTS=60
AUTH_MUTATION_IP_MAX_REQUESTS=120
AUTH_MUTATION_WINDOW_SECONDS=60
WS_HANDSHAKE_USER_MAX_REQUESTS=10
WS_HANDSHAKE_IP_MAX_REQUESTS=30
WS_HANDSHAKE_RATE_WINDOW_SECONDS=60
MEMBERSHIP_CACHE_TTL_MS=30000
MEMBERSHIP_CACHE_MAX_ENTRIES=10000
TRUST_PROXY=false
MESSAGE_MAX_REQUESTS=30
MESSAGE_WINDOW_SECONDS=60
TYPING_MAX_REQUESTS=5
TYPING_WINDOW_SECONDS=1
LOG_LEVEL=debug
```

### 13.2 Dependency failure policy

- PostgreSQL unavailable: readiness is false; operations requiring persistence fail with `503`.
- Redis unavailable: readiness is false and new WebSocket connections are rejected because global presence, Pub/Sub routing, and shared limits cannot be guaranteed.
- Signup/signin and authenticated HTTP mutation rate limiting fail closed with `503` when their required Redis limiter is unavailable. WebSocket handshake rate limiting also fails closed with HTTP `503` before upgrade when Redis is unavailable.
- HTTP reads that only require PostgreSQL may continue while Redis is down, provided the process remains healthy; readiness remains false.
- Do not silently fall back to process-local presence or rate limits.

## 14. Pagination contract

Direct and group history both use cursor pagination. The user directory (`GET /api/v1/users`) uses cursor pagination with default `limit=50`, maximum `limit=100`, stable `(created_at, id)` ordering, and case-insensitive name-prefix search applied before pagination. It excludes the authenticated user and returns only public profile fields (`id`, `name`), never phone numbers or other account identifiers. It returns `nextCursor` when more results exist; it never returns an unbounded list.

- `limit` defaults to `50`, minimum `1`, maximum `100`.
- `before` is an opaque base64url cursor encoding the exact PostgreSQL timestamp text (UTC, six fractional digits) and `id`. Never build the cursor timestamp from a JavaScript `Date`.
- SQL creates the cursor timestamp using `to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.US\"Z\"')`; the API encodes that string and the row ID. The query casts the exact timestamp string back to `timestamptz` and compares `(created_at, id) < ($createdAt::timestamptz, $id::uuid)`. This preserves PostgreSQL microsecond precision despite `pg` returning ordinary timestamps as millisecond-precision JavaScript `Date` objects.
- Return at most `limit` rows in ascending `(created_at, id)` order for display.
- `hasMore` is true when the extra row exists. `nextBefore` is generated from the oldest returned row when `hasMore` is true; otherwise it is `null`.
- Initial page: omit `before`. The same contract applies to `/messages` and `/groups/:groupId/messages`.
- For direct history, the conversation participant is supplied as `userId`; caller must be one of the two participants.

## 15. Group membership behavior

`DELETE /api/v1/groups/:groupId/members/:userId` supports both admin removal and self-leave:
- An admin may remove another member.
- A member may remove themselves.
- A member may not remove someone else.
- The last admin cannot leave, be removed, or be demoted. They must promote another current member in a committed transaction first, or explicitly delete the group.
- The last admin may explicitly delete the group.
- Missing target membership is `404`; insufficient permission is `403`; last-admin conflict is `409`.
- Lock the group row and perform authorization plus mutation in one transaction.

## 16. Canonical application error codes

HTTP and WebSocket transports share these domain codes. HTTP maps them to status codes; WebSocket returns the same code in its error envelope.

| Code | HTTP status | Meaning |
|---|---:|---|
| `VALIDATION_ERROR` | 400 | Invalid input or invalid state-independent request |
| `UNAUTHENTICATED` | 401 | Missing/invalid authentication |
| `FORBIDDEN` | 403 | Authenticated but not permitted |
| `NOT_FOUND` | 404 | Resource or membership absent |
| `CONFLICT` | 409 | Domain state conflict |
| `IDEMPOTENCY_CONFLICT` | 409 | Message ID reused for different logical content |
| `RATE_LIMITED` | 429 | Request/event limit exceeded |
| `DEPENDENCY_UNAVAILABLE` | 503 | Required dependency unavailable |
| `INTERNAL_ERROR` | 500 | Unexpected failure |

WebSocket protocol/transport codes: `INVALID_JSON`, `UNKNOWN_EVENT`, and `UNSUPPORTED_EVENT`. These are protocol errors, not HTTP domain statuses.


## 19. Additional precision and lifecycle decisions

### 19.1 Cursor timestamp precision

PostgreSQL `timestamptz` stores microseconds. The `pg` driver normally parses timestamp columns into JavaScript `Date`, which only preserves milliseconds. Therefore, cursor timestamps MUST be generated in SQL as exact UTC text with six fractional digits and carried through the API as strings. Do not serialize the ordinary `created_at` JavaScript `Date` into the cursor. Cursor SQL and examples are defined in `DATABASE.md`.

### 19.2 Presence global index

In addition to each user's connection sorted set, maintain the global sorted set `relay:presence:active_users`. Its members are user IDs and its score is the maximum unexpired connection-lease expiry for that user. Lua scripts maintain this index atomically with per-user connection sets. The global index supports online snapshots and expiry sweeps without keyspace-wide `SCAN`.

### 19.3 Send/connect race closure

After a newly inserted direct message commits, re-check recipient presence. If the recipient is online, publish `receive_message` regardless of whether the send-time path or reconnect path wins the `delivered_at IS NULL` transition. Only the path that wins that conditional transition publishes `delivered_messages` to the sender. The reconnect reconciliation query runs after the new lease is created and does not replay message bodies. A duplicate idempotent retry must not publish another `receive_message`. Offline recipients receive no live notification and recover the durable message through history/reconnect.

### 19.4 Read receipt ACK and delivery notification

`read_messages` accepts at most `READ_IDS_MAX=100` message IDs. Its success ACK is:
```json
{
  "event": "read_messages",
  "status": "ok",
  "messageIds": ["id-actually-updated-by-the-database"]
}
```
`messageIds` contains only IDs returned by the database `UPDATE ... RETURNING`, never the raw input list. The read transaction also identifies rows whose `delivered_at` was null before this operation. After commit, emit `delivered_messages` for only that newly delivered subset, followed by `read_messages` for all rows newly marked read. This prevents a read operation from consuming the pending-delivery transition without notifying the sender.

### 19.5 JWT and WebSocket expiry

V1 JWT lifetime is 24 hours and there is no refresh-token flow. Store the verified JWT `exp` timestamp in each WebSocket connection state. At expiry, close the socket with application close code `4001` and reason `AUTH_EXPIRED`; the client must re-authenticate and establish a new connection. HTTP requests after expiry require sign-in again. Logout clears the cookie but does not revoke a copied JWT or forcibly close sockets in V1.


## 20. Finalized security, rate-limit, and cache decisions

### 20.1 Authentication rate limits

Signup and signin use independent Redis-backed fixed-window (or stricter atomic sliding-window) counters for client IP and normalized E.164 account identifier:
- Signup: 5 attempts per IP and 5 per normalized identifier per 900 seconds.
- Signin: 10 attempts per IP and 10 per normalized identifier per 900 seconds.
Exceeding either dimension returns `429 RATE_LIMITED`. Redis unavailability fails closed with `503 DEPENDENCY_UNAVAILABLE`. Do not reveal whether an identifier exists.

Authenticated state-changing HTTP methods (`POST`, `PUT`, `PATCH`, `DELETE`) excluding signup/signin use independent limits of 60 requests per authenticated user and 120 per client IP per 60 seconds. This includes signout; signout has no additional counter and is idempotent. Read-only requests are not subject to this general mutation limit. Existing endpoint-specific limits, such as message-send limits, remain independently applicable. Exceeding either general limit returns `429`; Redis failure returns `503`.

### 20.2 WebSocket handshake-attempt limits

Before upgrade, enforce 10 attempts per user bucket and 30 attempts per IP per 60 seconds using Redis. Count failed authentication attempts in the IP bucket. Charge the IP bucket before JWT verification, including failed authentication attempts. Never use an unverified JWT subject as a user rate-limit key. Only after JWT signature and claims are successfully verified may the verified user ID be charged against the user bucket. Exceeding either applicable limit rejects the HTTP handshake with `429`; Redis failure rejects it with `503`. These attempt limits are separate from simultaneous connection caps (5 per user, 20 per IP).

### 20.3 Membership cache

The local typing-membership cache is bounded by `MEMBERSHIP_CACHE_TTL_MS=30000` and `MEMBERSHIP_CACHE_MAX_ENTRIES=10000`. Each cache entry maps one `groupId` to the complete `Set<userId>` of current members. It is used only for typing authorization/routing. PostgreSQL is authoritative for message and group-message authorization. After any membership/role mutation or group deletion commits, evict the entire affected group entry locally and publish a group-level `membership.invalidated` event with payload `{ groupId }`. If Pub/Sub is unavailable, disable cache reads and query PostgreSQL. On Pub/Sub recovery, clear the local cache before re-enabling cache reads. Failed publication is logged and metered; TTL remains a fallback, not the primary consistency mechanism.

### 20.4 Proxy trust

`TRUST_PROXY=false` by default. Production must configure the exact trusted proxy topology/hops or trusted proxy addresses; never blindly trust all forwarded headers. IP-based limits must use Express's correctly resolved client IP under that explicit configuration.

### 20.5 Environment and test isolation

Production defaults are documented in `.env.example`. Tests use isolated test-only environment overrides and must not weaken production defaults. Short JWT lifetimes and presence intervals are permitted only in isolated tests. Never disable Origin/CSRF validation globally. Smoke tests generate unique identities and clean only resources created by that run, including only namespaced smoke Redis keys.
