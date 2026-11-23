# Relay V1 Architecture

## 1. Architecture style

Relay V1 uses a **modular monolith**: one backend deployment with feature-oriented modules and explicit internal boundaries. It is not a microservice system.

The backend uses:
- Node.js + Express.js
- JavaScript ES Modules
- PostgreSQL through `pg` and parameterized raw SQL
- Redis for Pub/Sub, presence leases, and shared rate-limit state
- `ws` for WebSockets
- Zod for validation
- Pino for structured logging
- Argon2id for password hashing
- JWT in an HTTP-only cookie

## 2. High-level runtime

```mermaid
flowchart TB
  Client[Browser] -->|HTTPS + cookie| HTTP[Node HTTP Server]
  Client <-->|WSS + cookie| WS[ws WebSocket Server]
  HTTP --> Express[Express app]
  Express --> Modules[Feature modules]
  WS --> Gateway[WebSocket gateway]
  Gateway --> WSHandlers[WebSocket handlers]
  Modules --> Services[Application services]
  WSHandlers --> Services
  Services --> Repositories[Repositories]
  Repositories --> PG[(PostgreSQL)]
  Services --> Redis[(Redis)]
  Gateway --> LocalSockets[Process-local socket registry]
  Redis --> PubSub[Pub/Sub subscribers on every instance]
  PubSub --> LocalSockets
```

One Node HTTP server owns the listening socket. Express handles HTTP requests; `ws` handles upgrades on that same server. PostgreSQL is durable state. Redis is coordination and transient messaging infrastructure.

## 3. Repository layout

```text
relay/
├── docker-compose.yml
├── .env
├── .env.example
├── frontend/
│   └── Dockerfile
└── backend/
    ├── Dockerfile
    ├── package.json
    ├── database/
    │   ├── migrations/
    │   └── seeds/
    └── src/
        ├── app.js
        ├── index.js
        ├── config/
        │   ├── env.js
        │   ├── db.js
        │   └── redis.js
        ├── core/
        │   ├── errors/
        │   │   ├── appError.js
        │   │   ├── errorCodes.js
        │   │   └── errorMapper.js
        │   ├── utils/
        │   │   ├── asyncHandler.js
        │   │   ├── logger.js
        │   │   └── pagination.js
        │   ├── middleware/
        │   │   ├── authenticate.js
        │   │   ├── checkRole.js
        │   │   ├── checkOwnership.js
        │   │   ├── validate.js
        │   │   ├── rateLimiter.js
        │   │   ├── csrf.js
        │   │   └── errorHandler.js
        │   ├── errors/
        │   └── utils/
        ├── modules/
        │   ├── auth/
        │   │   ├── routes.js
        │   │   ├── controller.js
        │   │   ├── service.js
        │   │   ├── repository.js
        │   │   ├── validator.js
        │   │   └── dtos.js
        │   ├── users/
        │   │   ├── routes.js
        │   │   ├── controller.js
        │   │   ├── service.js
        │   │   ├── repository.js
        │   │   ├── validator.js
        │   │   └── dtos.js
        │   ├── messages/
        │   │   ├── routes.js
        │   │   ├── controller.js
        │   │   ├── service.js
        │   │   ├── repository.js
        │   │   ├── validator.js
        │   │   └── dtos.js
        │   ├── conversations/
        │   │   ├── routes.js
        │   │   ├── controller.js
        │   │   ├── service.js
        │   │   ├── repository.js
        │   │   ├── validator.js
        │   │   └── dtos.js
        │   └── groups/
        │       ├── routes.js
        │       ├── controller.js
        │       ├── service.js
        │       ├── repository.js
        │       ├── validator.js
        │       └── dtos.js
        ├── infrastructure/
        │   └── redis/
        │       ├── redis.publisher.js
        │       └── scripts/
        │           ├── presence.add.lua
        │           ├── presence.remove.lua
        │           └── presence.sweep.lua
        └── websocket/
            ├── websocket.gateway.js
            ├── websocket.service.js
            ├── websocket.validator.js
            ├── connection.manager.js
            ├── presence.service.js
            ├── pubsub.service.js
            └── handlers/
                ├── message.handler.js
                ├── group.handler.js
                └── presence.handler.js
```

Use the same filenames in every feature module: `routes.js`, `controller.js`, `service.js`, `repository.js`, `validator.js`, and `dtos.js`. Do not prefix filenames with the module name.

## 4. Dependency rules

```text
Routes -> Controller -> Service -> Repository -> PostgreSQL
                         |
                         +-> other module service (public interface only)
```

- **Routes:** declare URL, middleware, and controller method.
- **Controllers:** translate HTTP request/response. No SQL or business rules.
- **Services:** own business rules, authorization decisions that require domain state, and transaction orchestration.
- **Repositories:** own SQL statements and row mapping. They do not make HTTP responses or publish socket events.
- **Validators:** define Zod schemas for request/event input.
- **DTOs:** define public response shapes and mapping helpers.
- **Core:** cross-cutting middleware, errors, and utilities only.
- **WebSocket gateway:** transport lifecycle, authentication, parsing, dispatch, and socket registration.
- **WebSocket handlers:** translate validated events into service calls and outbound events.

Modules must not reach into another module's repository. Cross-module operations go through the other module's service interface. Avoid circular dependencies.

In the case of direct messaging, message insertion and direct conversation metadata tracking are transactionally coupled: `messagesRepository.createDirectMessageWithIdempotency` atomically updates `direct_conversations` inside the same PostgreSQL transaction to preserve referential and temporal consistency. For listing, `conversationsRepository` joins `direct_conversations`, `users`, and `messages` using keyset pagination.

## 5. Startup and shutdown

`index.js`:
1. Load and validate environment variables.
2. Create PostgreSQL pool.
3. Create Redis clients.
4. Create Express app.
5. Create one Node HTTP server from the Express app.
6. Attach the WebSocket gateway to that HTTP server.
7. Initialize Redis subscriptions before accepting traffic.
8. Start listening.
9. On SIGTERM/SIGINT, stop accepting new connections, close WebSockets, stop heartbeat timers, close Redis clients, and end the PostgreSQL pool.

Fail startup if required runtime infrastructure cannot initialize. Do not run SQL migrations in every API process. Compose runs a one-shot `migrate` service after PostgreSQL is healthy; the backend depends on `migrate` completing successfully. The migration runner uses a PostgreSQL advisory lock and `schema_migrations` table. Redis subscriptions and presence sweeper initialize before the API begins accepting traffic.

## 6. HTTP request flow

```text
Request
 -> request ID + Pino logger
 -> security headers
 -> CORS
 -> cookie parser
 -> JSON parser / size limit
 -> Origin/CSRF check for state-changing cookie-authenticated routes
 -> route
 -> authentication
 -> role/ownership checks
 -> Zod validation
 -> controller
 -> service
 -> repository / transaction
 -> DTO
 -> response
```

The precise middleware order must ensure preflight requests are handled correctly and CSRF checks run before state-changing application logic.

## 7. Database access and transactions

- Create one `pg.Pool` per process.
- Use parameterized queries. Never concatenate user input into SQL.
- Repositories receive a query executor, which may be the pool or a checked-out transaction client.
- Services own transaction boundaries and pass the transaction client to repositories.
- Always `COMMIT` on success and `ROLLBACK` on failure; release clients in `finally`.
- Keep transactions short. Do not perform Redis network publication while holding a database transaction open.
- Use unique constraints as the final defense against concurrent duplicate inserts.

## 8. Direct message write and notification

```mermaid
sequenceDiagram
  participant C as Sender client
  participant G as WS gateway
  participant S as Message service
  participant DB as PostgreSQL
  participant R as Redis Pub/Sub
  participant P as Recipient instance
  C->>G: send_message(id,to,content)
  G->>S: authenticated sender + validated payload
  S->>DB: insert or resolve idempotent retry
  DB-->>S: persisted message
  S->>DB: commit message
  S-->>G: persisted result
  G-->>C: ack(messageId,status)
  S->>R: publish receive_message (if recipient has an active lease)
  R->>P: recipient instance subscriber callback
  P-->>P: deliver to recipient's local socket(s)
  Note over DB,R: ACK travels directly from the originating gateway to sender; Pub/Sub routes only recipient notification. DB commit and Pub/Sub are not atomic in V1
```

The service commits a newly inserted message before publishing. After commit, re-check recipient presence. If a valid lease exists, publish `receive_message` to the recipient through Redis Pub/Sub regardless of whether the send-time or reconnect path wins the conditional `delivered_at IS NULL` transition. Only the path that wins that transition publishes `delivered_messages` to the original sender. A Pub/Sub failure is logged, but the durable message remains. A retry with the same ID returns the original row and must not publish a duplicate `receive_message`. The reconnect path creates the presence lease before reconciliation, conditionally marks pending rows delivered, and notifies original senders only for rows it newly transitioned; it does not replay message bodies.

## 9. Redis presence design

### 9.1 Why a simple counter is not enough

A user-level `INCR`/`DECR` counter handles multiple active sockets only while all closes are processed. A process crash can skip `DECR`, leaving the user falsely online. A fixed TTL on the counter can also expire while a healthy long-lived connection remains active unless refreshed safely.

### 9.2 V1 design: per-connection leases

- Each accepted socket receives a cryptographically random connection ID.
- Redis stores a lease for that connection with a short TTL.
- The server sends a native WebSocket `ping` every `PRESENCE_HEARTBEAT_INTERVAL_MS=25000`. A valid `pong` must arrive before the next ping deadline; refresh the Redis lease only on the corresponding `pong`. If the expected `pong` is missing, terminate/close the socket and clean up its lease. Do not refresh a lease merely because the socket object exists.
- On close, the server removes only that connection's lease.
- User online status is derived from the existence of at least one unexpired lease.
- Use atomic Redis Lua scripts or equivalent atomic commands for add/refresh/remove and online-transition detection.
- Publish `online` only when the user transitions from no valid leases to at least one.
- Publish `offline` only when the last valid lease is removed/expired.
- Expiry cleanup must be designed so an old connection's expiry cannot mark a user offline while another connection is active.
- The process-local `Map<userId, Set<WebSocket>>` is only for local socket delivery, not global presence truth. All recipient notifications, including recipients connected to the same backend instance, are routed through Redis Pub/Sub subscribers; do not also deliver directly from the message service to local sockets. Sender ACKs remain direct to the originating socket.

Redis key layout is an implementation detail but must support:
- user -> active connection IDs
- connection ID -> lease/TTL
- atomic transition detection
- periodic cleanup of expired connection IDs

V1 representation:
- `relay:presence:user:<userId>:connections` is a Redis sorted set. Each member is a connection ID; its score is the lease expiry time in Unix milliseconds.
- `relay:presence:connection:<connectionId>` stores the owning user ID and has a TTL slightly longer than the sorted-set lease window.
- `relay:presence:active_users` is a global sorted set: member=user ID, score=maximum active connection expiry for that user. This index is mandatory for global enumeration.
- Lua scripts atomically add/refresh a lease, remove a connection, sweep expired sorted-set members, recompute the per-user maximum expiry, and maintain `active_users`.
- The sweeper queries expired users from `active_users` with `ZRANGEBYSCORE`; it does not use `SCAN` or `KEYS`.
- `online_users` snapshots enumerate the global `active_users` sorted set after pruning expired users.
- Every backend instance runs a sweeper every `PRESENCE_SWEEP_INTERVAL_MS`. Sweeps are safe to run concurrently because the script performs expiry removal and transition detection atomically.
- Snapshot queries filter expired scores and clean stale members atomically; never count expired entries as online.
- On add, set score to `now + PRESENCE_LEASE_TTL_SECONDS`; heartbeat interval is `PRESENCE_HEARTBEAT_INTERVAL_MS`.
- Initial values: heartbeat 25 seconds, lease TTL 75 seconds, sweep 15 seconds.
- A sorted-set entry is not itself a Redis TTL, so the sweeper is mandatory. The per-connection key TTL is a secondary cleanup signal, not the global truth.

## 10. Redis Pub/Sub

- Separate publisher and subscriber clients.
- Use exactly three responsibility-specific channels: `relay:pubsub:messages`, `relay:pubsub:presence`, and `relay:pubsub:membership`.
- All messages use the shared versioned envelope `{ event, version, occurredAt, payload }`; routing identifiers belong in event-specific payloads.
- Validate internal Pub/Sub payloads against the event-specific schema before dispatch.
- Subscribers deliver only to local sockets.
- Pub/Sub is at-most-once/transient. It is not a queue and does not replay missed notifications.
- Never use Pub/Sub as the source of truth for messages, membership, or receipts.

## 11. WebSocket connection lifecycle

1. Receive HTTP upgrade request.
2. Validate Origin allowlist.
3. Charge the Redis-backed IP handshake-attempt bucket (30 per IP per 60 seconds) before JWT verification; failed authentication attempts count in this bucket. Never use an unverified JWT subject as a user bucket key.
4. Parse cookie and verify JWT signature and claims. Only after successful verification, charge the user bucket (10 per verified user per 60 seconds). Reject over-limit attempts before upgrade.
5. Enforce simultaneous connection limits (5 per user, 20 per IP) and handshake timeout.
6. Complete upgrade only after all checks pass.
7. Register socket in local connection manager.
8. Create Redis presence lease.
9. TASK-016 sends the `online_users` snapshot from the global active-users index after the lease is created; TASK-016 owns snapshot construction and gateway lifecycle wiring.
10. Process pending direct-message delivery state.
11. Store JWT `exp` in connection state and schedule socket closure at token expiry (`4001`, `AUTH_EXPIRED`).
12. Start heartbeat/lease refresh.
13. Validate and dispatch inbound events.
14. On close/error, stop timers, remove local socket, remove only its Redis lease, and pass any offline transition result to TASK-016 for event publication.

Register close/error handling early enough to clean up failures during asynchronous initialization. Make connection initialization idempotent so partial failures do not leak leases or local sockets.

## 12. Security controls

- Helmet and strict CORS allowlist.
- Cookie security attributes appropriate to deployment.
- Origin validation on WebSocket upgrade.
- CSRF/Origin validation for state-changing cookie-authenticated HTTP requests.
- Zod validation for every external payload.
- Body and WebSocket frame size limits.
- Rate limits for signup/signin by IP and normalized E.164 identifier; authenticated HTTP mutations by user and IP; WebSocket handshake attempts by user and IP; message sends; and typing events. Redis failure for shared limits fails closed with `503`.
- Password policy: 12-128 characters, spaces and Unicode allowed, no composition rules, never trim; Argon2id.
- International E.164 phone numbers validated with a maintained phone-number library; no country allowlist.
- `TRUST_PROXY=false` by default; production explicitly trusts only the configured proxy topology.
- Shared Redis-backed rate limits where multi-instance consistency matters.
- Parameterized SQL only.
- Argon2id password hashing.
- No secrets or message bodies in logs.
- Authorization on every resource access, including group membership and message ownership.
- Security headers and dependency updates.

## 13. Failure semantics

| Failure | Required behavior |
|---|---|
| PostgreSQL unavailable | Fail readiness; message writes fail clearly; do not ACK success |
| Redis unavailable | Fail readiness for features requiring Redis; do not claim global presence or realtime delivery |
| DB write succeeds, Pub/Sub fails | Keep DB row; log/record notification failure; client recovers through history |
| Backend process crashes | Socket connections close; leases expire; stale presence is removed |
| Client reconnects | Re-authenticate, refresh presence lease, reconcile pending delivery receipts, reload HTTP history |
| Duplicate message retry | Return existing row without duplicate insert or duplicate notification |
| Conflicting duplicate ID | Return conflict |
| Invalid WebSocket payload | Send structured error; do not dispatch |
| Unauthorized WebSocket | Reject upgrade or close with documented policy code |

## 14. Observability

Pino structured logs should include request ID or connection ID, user ID where safe, module, operation, duration, and outcome. Do not log tokens, passwords, or message content.

Expose:
- HTTP request count and latency
- HTTP error count
- WebSocket active connections
- WebSocket connection failures
- Redis publish failures
- Presence lease refresh/cleanup failures
- Database pool usage and query errors
- Message persistence outcomes
- Rate-limit rejections

Prometheus/Grafana integration and load testing are deployment-phase work, but instrumentation names should be planned consistently.


## 15. Membership cache invalidation

A short-lived local membership cache may be used to avoid a database query for every group typing event. It is an optimization only:
- Each bounded cache entry maps one `groupId` to the complete `Set<userId>` of current members.
- Cache entries use `MEMBERSHIP_CACHE_TTL_MS=30000` and the global entry bound `MEMBERSHIP_CACHE_MAX_ENTRIES=10000`.
- Membership/role mutations and group deletion commit in PostgreSQL first.
- Immediately evict the entire affected group entry in the mutating instance after commit, then publish `membership.invalidated` with `{ groupId }` on `relay:pubsub:membership`.
- Every backend instance evicts that group entry on receipt.
- If Pub/Sub is unavailable, disable membership-cache reads and query PostgreSQL for typing authorization. Clear the local cache before resuming cache reads after Pub/Sub reconnects. Log and meter failed publication. The 30-second TTL is a fallback. Message/group-message authorization always checks PostgreSQL.
- Do not publish invalidation before the transaction commits.

## 16. Error mapping

Use shared `core/errors/errorCodes.js` and `appError.js`. Domain services throw typed application errors; HTTP middleware and WebSocket gateway map them to transport-specific envelopes. Shared codes: `VALIDATION_ERROR`, `UNAUTHENTICATED`, `FORBIDDEN`, `NOT_FOUND`, `CONFLICT`, `IDEMPOTENCY_CONFLICT`, `RATE_LIMITED`, `DEPENDENCY_UNAVAILABLE`, `INTERNAL_ERROR`. WebSocket protocol errors additionally include `INVALID_JSON`, `UNKNOWN_EVENT`, and `UNSUPPORTED_EVENT`.

## 17. Redis failure policy

- Redis is required for global presence, cross-instance Pub/Sub, and shared rate limits.
- If Redis cannot initialize, do not accept new WebSocket connections and report readiness false.
- Signup/signin limits fail closed with `503` if the shared limiter is unavailable.
- PostgreSQL-only HTTP reads may continue while PostgreSQL is healthy, but overall readiness remains false.
- Never silently downgrade to local-only presence or local-only shared rate limiting.

## 18. Cookie deployment

Prefer same-site frontend/API deployment. For `app.example.com` plus `api.example.com`, use `SameSite=Lax`, `Secure=true` in production, `HttpOnly=true`, and exact credentialed CORS. If the frontend and API are cross-site, use `SameSite=None; Secure`, require strict Origin validation on state-changing HTTP requests and WebSocket upgrades, and keep CORS allowlisted. Origin validation is required even if CORS is configured.


## 19. Cursor precision

PostgreSQL `timestamptz` precision is microseconds; JavaScript `Date` is milliseconds. Never construct a pagination cursor from a `Date` returned by `pg`. History SQL returns an additional exact timestamp string:
```sql
to_char(created_at AT TIME ZONE 'UTC',
        'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_created_at
```
The cursor encodes this string and the UUID. The next query passes the timestamp string unchanged and casts it to `timestamptz`. The display-facing `created_at` value is separate from the cursor value.

## 20. Global presence index

The global `relay:presence:active_users` sorted set is required:
- Member: user ID.
- Score: maximum expiry timestamp among that user's active connection leases.
- Add/refresh/remove/sweep Lua scripts maintain this index atomically with the per-user connection sorted set and companion connection key.
- A user's global score is recomputed after expired connections are pruned. Remove the user from the global index only when no valid connection remains.
- Sweeper enumerates expired users with `ZRANGEBYSCORE active_users -inf now`; online snapshots enumerate the global sorted set. Neither operation uses keyspace-wide `SCAN` or `KEYS`.
- If snapshot payload size becomes a measured problem, add pagination as a separately specified protocol change. V1 does not define a snapshot pagination event.

## 21. Direct-message connect/send race

After the direct-message insert commits, the sender path re-checks recipient presence. If online, it conditionally updates the row to set `delivered_at` and publishes the receive notification. The reconnect path also marks pending messages delivered after establishing its lease. Both paths use `WHERE delivered_at IS NULL RETURNING ...`, so only the path that changes the row emits the delivery transition. This closes the race where the reconnect query runs before the message commit but the sender's initial presence check ran before the connection appeared.

## 22. JWT expiry on WebSockets

JWT lifetime is 24 hours in V1; there is no refresh token. Store `exp` in connection state and schedule closure at the token's expiry using WebSocket close code `4001` and reason `AUTH_EXPIRED`. Clear the timer during all cleanup paths. Client reconnect requires a valid cookie, so after expiry the user must sign in again.


## 23. Finalized cross-cutting configuration and ownership

### Presence ownership

TASK-015 owns the complete lease lifecycle: atomic create/refresh/remove operations, per-user connection sorted sets, companion connection keys, global `relay:presence:active_users` maintenance, and zero-to-one/one-to-zero transition detection. Every Lua operation that changes a user's leases maintains the global index atomically. TASK-015 returns transition information and does not publish presence events. TASK-016 owns expiry sweeping, global online snapshots, cross-instance orchestration, and publishing online/offline events. TASK-016 extends the TASK-015 index and must not implement a second index.

### Canonical presence settings

`PRESENCE_HEARTBEAT_INTERVAL_MS=25000`, `PRESENCE_LEASE_TTL_SECONDS=75`, and `PRESENCE_SWEEP_INTERVAL_MS=15000`. The suffixes are part of the contract; do not substitute older aliases such as `PRESENCE_TTL_MS`, `HEARTBEAT_MS`, or `SWEEP_MS`.

### Canonical rate limits

- Signup: 5/IP and 5/normalized E.164 identifier per 900 seconds.
- Signin: 10/IP and 10/normalized E.164 identifier per 900 seconds.
- Authenticated HTTP mutations, including signout: 60/user and 120/IP per 60 seconds.
- WebSocket handshake attempts: 10/user and 30/IP per 60 seconds, before upgrade.
- Simultaneous WebSockets remain capped at 5/user and 20/IP.

All shared counters use Redis and fail closed with `503 DEPENDENCY_UNAVAILABLE` when Redis is unavailable. Exceeding a configured limit returns `429 RATE_LIMITED`.

### Other canonical settings

`MEMBERSHIP_CACHE_TTL_MS=30000`, `MEMBERSHIP_CACHE_MAX_ENTRIES=10000`, `JWT_EXPIRES_IN=24h`, and `TRUST_PROXY=false`. Production proxy trust must be explicitly configured to match the network topology.
