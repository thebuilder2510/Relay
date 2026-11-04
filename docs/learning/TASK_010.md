# TASK-010: Redis Pub/Sub Integration Learning Record

## 1. Task outcome
- **Goal:** Route direct-message recipient notifications across backend instances using Redis Pub/Sub (`relay:pubsub:messages`) while keeping PostgreSQL as the sole durable source of truth and sender ACKs direct to the originating gateway.
- **Final status:** Passed verification (ready for developer review)
- **Related specifications:** `Tasks/TASK_010_REDIS_PUBSUB_INTEGRATION.md`, `WEBSOCKET_SPEC.md`, `ARCHITECTURE.md`, `DATABASE.md`

---

## 2. Concepts learned

### 1. Redis Connection Modes: Dedicated Subscriber Client vs. General Command Client
- **Explanation:** In the Redis protocol (RESP), once a client enters the subscriber state by executing `SUBSCRIBE`, `PSUBSCRIBE`, `SSUBSCRIBE`, it transitions into subscriber mode. In this mode, the connection will only accept subscription lifecycle commands (`SUBSCRIBE`, `PSUBSCRIBE`, `UNSUBSCRIBE`, `PUNSUBSCRIBE`, `PING`, `RESET`, `QUIT`). Any attempt to execute general key-value commands, run Lua scripts, or invoke `PUBLISH` on that same connection produces an error.
- **Where Relay uses it:** `backend/src/config/redis.js` exports two dedicated instances: `redis` (primary client for general commands, rate limits, and publishing) and `redisSubscriber` (dedicated subscriber client for Redis Pub/Sub channels), both instantiated via `createRedisClient({ ... })`.
- **Why this approach was chosen:** It cleanly separates duties, prevents command blockage, and preserves connection hygiene across distributed workers.

### 2. Transient At-Most-Once Pub/Sub vs. Durable Storage
- **Explanation:** Redis Pub/Sub is an at-most-once message distribution primitive. It does not buffer, queue, or persist messages. If a recipient or an instance subscriber is temporarily disconnected when a message is published, that message is not held or replayed upon reconnection.
- **Where Relay uses it:** `relay:pubsub:messages` channel managed by `backend/src/ws/pubsub.js`.
- **Why this approach was chosen:** PostgreSQL is Relay's sole durable source of truth. Redis Pub/Sub acts solely as an instant, cross-instance notification hint to awaken online recipient WebSockets. When a client reconnects after an outage, it recovers any missed messages through the paginated HTTP history endpoint (`GET /api/v1/messages`), entirely avoiding distributed queue state, message deduplication brokers, or dual-write distributed transaction complexity.

### 3. Decoupled Execution Order: DB Commit → Sender ACK → Redis Publish → Local Delivery
- **Explanation:** Direct messaging involves four sequential phases:
  1. *PostgreSQL Commit:* Atomic persistence using `INSERT ... ON CONFLICT (id) DO NOTHING`.
  2. *Direct Sender ACK:* Sender WebSocket receives an immediate `ack` frame containing `{ event: "send_message", status: "accepted", messageId }` directly from the originating gateway.
  3. *Redis Pub/Sub Publication:* Originating gateway publishes a versioned `message.created` envelope to `relay:pubsub:messages`.
  4. *Subscriber Delivery:* Redis Pub/Sub subscriber on all active instances (including the sender's own instance) receives the event, validates the schema, resolves local sockets via `connectionManager.getUserConnections(...)`, and sends the `receive_message` frame.
- **Where Relay uses it:** `backend/src/ws/gateway.js` and `backend/src/ws/pubsub.js`.
- **Why this approach was chosen:**
  - Sender ACKs are never published over Redis Pub/Sub, keeping Redis traffic strictly scoped to recipient delivery.
  - A Redis publication failure cannot rollback or invalidate an already committed PostgreSQL transaction.
  - An ACK delivery failure (e.g. sender abruptly closed connection) does not prevent recipient notification.

### 4. Reconnection Resubscription Invariant and Listener Accumulation Prevention
- **Explanation:** `ioredis` automatically restores channel subscriptions upon reconnection. Registering manual `subscriber.subscribe()` calls inside a `'ready'` event listener causes redundant network commands and potential duplicate subscriptions. Furthermore, adding message handlers on reconnect leads to handler accumulation, where each reconnect adds another listener and multiplies delivered frames.
- **Where Relay uses it:** `createPubSub` factory in `backend/src/ws/pubsub.js`.
- **Why this approach was chosen:** Registering the `'message'` event handler exactly once during `pubsub.start()`, calling `subscriber.subscribe()` once, and relying on `ioredis` built-in resubscription ensures that listener count remains invariant (`listenerCount('message') === 1`) across any number of disconnect/reconnect cycles.

### 5. Calendar-Accurate ISO UTC Timestamp Validation with Microsecond Precision
- **Explanation:** JavaScript's `Date.prototype.toISOString()` truncates timestamps to millisecond precision (`.SSSZ`), whereas PostgreSQL stores timestamps with microsecond precision (`.SSSSSSZ`). Comparing `new Date(val).toISOString() === val` causes false rejections of valid database timestamps containing 4 to 6 fractional digits. Furthermore, JavaScript's `Date.UTC(year, ...)` constructor maps two-digit years (0 to 99) to `1900 + year` (e.g. 26 becomes 1926).
- **Where Relay uses it:** `isValidIsoUtcTimestamp` and `isoUtcTimestampSchema` in `backend/src/ws/validator.js`.
- **Why this approach was chosen:** The calendar-accurate validator checks ISO format (`YYYY-MM-DDTHH:mm:ss[.SSSSSS]Z`), rejects year 0000 (`year < 1`), extracts numeric components, and anchors year assignment with `d.setUTCFullYear(year)` on a sanitized base date. This guarantees accurate calendar validation for all years 0001–9999 (including 0026 and 0099) while verifying calendar rollover (e.g. Feb 30 and non-leap Feb 29 rejected; leap Feb 29 accepted).

### 6. Circular Dependency Elimination via Neutral Modules
- **Explanation:** `gateway.js` required `publishMessageCreated` from `pubsub.js`, while `pubsub.js` required `sendWsSafe` to safely dispatch frames to WebSockets without throwing. Importing `sendWsSafe` directly between `gateway.js` and `pubsub.js` created a circular dependency.
- **Where Relay uses it:** Extracted `sendWsSafe` to `backend/src/ws/send.js`, imported cleanly by both `gateway.js` and `pubsub.js`.
- **Why this approach was chosen:** Keeps the dependency graph strictly hierarchical: `send.js` is a leaf transport utility, `gateway.js` and `pubsub.js` are orchestration layers.

---

## 3. Architecture and execution flow

### Data Flow for Distributed Direct Messaging:
```
[Client A (Instance 1)]
       │
       ▼ (1) WebSocket: send_message
[Gateway 1 (Instance 1)]
       │
       ▼ (2) Atomic Insert
[PostgreSQL DB] ─── committed ───► (3) Direct Sender ACK ───► [Client A (Instance 1)]
       │
       ▼ (4) Redis Publish (message.created)
[Redis Pub/Sub Channel: relay:pubsub:messages]
       │
       ├─────────────────────────────────────────┐
       ▼                                         ▼
[Pub/Sub Subscriber (Instance 1)]         [Pub/Sub Subscriber (Instance 2)]
       │                                         │
       ▼ (5a) Check local sockets               ▼ (5b) Check local sockets
[ConnectionManager 1] (no Client B)       [ConnectionManager 2] (finds Client B)
       │                                         │
    (dropped)                                    ▼ (6) WebSocket: receive_message
                                          [Client B (Instance 2)]
```

### Invariants:
1. `relay:pubsub:messages` carries versioned envelopes matching `{ event: "message.created", version: 1, occurredAt, payload: { recipientUserId, message } }`.
2. All recipient notifications (even when sender and recipient are on the same instance) route uniformly through Redis Pub/Sub subscriber delivery.
3. Sender ACKs are local-only and are never published to Redis Pub/Sub.
4. Idempotent retries (`isDuplicate === true`) do NOT publish to Redis Pub/Sub a second time.
5. Server startup fails closed: if Pub/Sub subscriber cannot connect and subscribe, `pubsub.start()` throws and `server.listen()` is never called.
6. Pub/Sub subscriber drops malformed JSON or unknown event types safely without throwing or crashing.

---

## 4. Implementation decisions and trade-offs

1. **Uniform Routing via Pub/Sub for Same-Instance and Cross-Instance Delivery:**
   - *Decision:* Removed the direct local recipient socket dispatch loop from `gateway.js`. All notifications proceed through `pubsub.publishMessageCreated(...)` and are delivered by the subscriber listener.
   - *Rationale:* Eliminates split-brain delivery logic and prevents duplicate deliveries (where a local recipient would otherwise receive both a local socket push and a Pub/Sub push).
2. **Pub/Sub Factory Pattern (`createPubSub`):**
   - *Decision:* Implemented `createPubSub({ publisher, subscriber, connectionManager })` as an injectable factory rather than a rigid singleton.
   - *Rationale:* Allows genuine multi-instance integration testing in `scripts/smoke.js` (spinning up Instance 1 on port 3099 and Instance 2 on port 3100 sharing the same Redis broker and PostgreSQL DB) while production `index.js` instantiates the application-wide singleton.
3. **Decoupled Gateway Shutdown:**
   - *Decision:* `index.js` exclusively owns Pub/Sub start and close lifecycles. `gateway.js` does not open or close Pub/Sub. Furthermore, gateway upgrade shutdown tracking (`isShuttingDown`) is scoped per-instance to prevent auxiliary test gateways from disrupting primary gateway upgrades.

---

## 5. Debugging symptoms, root causes, and fixes

1. **`ioredis` URL vs. Options Port Precedence:**
   - *Symptom:* `createRedisClient({ port: 59999 })` in startup failure test still connected to port 6379 instead of failing.
   - *Root Cause:* When `new Redis(env.REDIS_URL, options)` is invoked, `ioredis` prioritizes the parsed URL string over `options.port`.
   - *Fix:* Updated `createRedisClient(options)` to destructure `{ url = env.REDIS_URL, ...restOptions }`, allowing tests to supply a custom URL (`redis://127.0.0.1:59999`).
2. **`disconnect(true)` Premature Promise Resolution:**
   - *Symptom:* Reconnection smoke test timed out waiting for matching recipient notification frame.
   - *Root Cause:* Calling `if (redisSubscriber.status === 'ready') return resolve()` right after `redisSubscriber.disconnect(true)` resolved immediately because the socket had not transitioned to disconnected on that microtask, causing the test message to be sent while the subscriber was dropped.
   - *Fix:* Explicitly waited for the `'reconnecting'` event followed by the `'ready'` event before resuming test dispatch.
3. **Module-Level `isShuttingDown` Flag in Gateway:**
   - *Symptom:* Closing Instance 2 in multi-instance cross-routing tests caused subsequent connection attempts on Instance 1 to be rejected with HTTP 503.
   - *Root Cause:* `isShuttingDown` was a module-level variable in `gateway.js` and was set to `true` when `gateway2.closeGateway()` was called.
   - *Fix:* Scoped `isInstanceShuttingDown` to each gateway closure, and only updated module-level `isShuttingDown` when the primary instance shut down.
4. **Asynchronous Socket Termination on `quit()`:**
   - *Symptom:* `assert(teardownSub.status === 'end')` failed because status was still `'ready'` immediately after `await subscriber.quit()`.
   - *Root Cause:* `subscriber.quit()` resolves after the Redis server sends `OK`, but the TCP socket teardown to `'end'` occurs on the next event loop tick.
   - *Fix:* Updated `pubsub.close()` to await the `'end'` event if `subscriber.status !== 'end'`.

---

## 6. Phase 1 verification results

All checks executed through `npm run smoke` (`backend/scripts/smoke.js`), covering 391 assertions across Sections 1 through 13.

| Verification Check | Target Component | Actual Result |
| :--- | :--- | :--- |
| **Check 1: Client Separation** | `redis` vs `redisSubscriber` | **Passed** (`redis !== redisSubscriber`, distinct options) |
| **Check 2: Startup Fail-Closed** | `pubsub.start()` with bad port & `startServer()` simulation | **Passed** (Throws on connection failure; `server.listen()` is never called) |
| **Check 3: ISO UTC Timestamp Validation** | `isValidIsoUtcTimestamp`, Zod schema | **Passed** (All cases verified: 3-digit ms, 6-digit µs, 0-fraction, impossible dates, invalid offsets, 0026/0099 accepted, 0000 rejected) |
| **Check 4: Same-Instance Routing** | User A → User B on Instance 1 | **Passed** (Accepted ACK to sender, notification via Pub/Sub) |
| **Check 5: Sender ACK Isolation** | Redis monitor on `relay:pubsub:messages` | **Passed** (Only `message.created` published; 0 ACK frames published) |
| **Check 6: Idempotent Republish Suppression** | Duplicate `send_message` retry | **Passed** (Duplicate ACK returned; 0 additional Pub/Sub publishes) |
| **Check 7: Genuine Cross-Instance Routing** | Instance 1 (port 3099) → Instance 2 (port 3100) | **Passed** (User B on Instance 2 receives notification from Instance 1) |
| **Check 8: Malformed Envelope Resilience** | Invalid JSON, invalid schemas, unknown events | **Passed** (Subscriber logs and drops gracefully; subsequent message delivered) |
| **Check 9: Subscriber Reconnection** | Subscriber disconnect & reconnect | **Passed** (Automatic resubscription restores message delivery) |
| **Check 10: Repeated Reconnect Invariant** | 3 reconnect cycles | **Passed** (`listenerCount('message') === 1`; exactly 1 notification delivered) |
| **Check 11: Redis Publication Failure Resilience** | Stubbed Redis publish error | **Passed** (DB commits; sender gets direct ACK; server does not crash) |
| **Check 12: Clean Teardown** | `pubsub.close()` | **Passed** (Listeners removed; subscriber status cleanly `'end'`) |

---

## 7. Limitations and next learning targets

- **Limitations:**
  - Redis Pub/Sub is transient and at-most-once. If a recipient is offline or reconnecting, the notification frame is dropped; client history catch-up via HTTP pagination (`GET /api/v1/messages`) is required for durable synchronization.
  - Presence events (`relay:pubsub:presence`) and membership events (`relay:pubsub:membership`) are explicitly excluded and reserved for later tasks.
  - Delivery receipts (`delivered_at`, `read_at`) remain null in this task.
- **Next learning target:**
  - `TASK-011`: Group Messaging and Channel/Membership foundation.
