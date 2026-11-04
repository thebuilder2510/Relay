# TASK-009: WebSocket Direct Messaging Learning Record

## 1. Task outcome
- **Goal:** Implement direct-message sending over WebSockets (`send_message` event), persist messages transactionally in PostgreSQL using atomic idempotency, ACK the sender directly, and notify same-instance recipients via the local connection manager.
- **Final status:** Passed verification (ready for developer review)
- **Related specifications:** `Tasks/TASK_009_WEBSOCKET_DIRECT_MESSAGING.md`, `WEBSOCKET_SPEC.md`, `ARCHITECTURE.md`, `DATABASE.md`

---

## 2. Concepts learned

### 1. Atomic PostgreSQL Idempotency via `ON CONFLICT (id) DO NOTHING`
- **Explanation:** In distributed systems, retries and concurrent operations can easily cause duplicate processing or unhandled constraint violations if implemented via separate "find then insert" checks. By executing `INSERT INTO messages (...) VALUES (...) ON CONFLICT (id) DO NOTHING RETURNING ...`, PostgreSQL's unique index constraint evaluates atomicity at the storage engine level. If a row is returned, the insertion was newly committed. If 0 rows are returned, a conflict occurred, and a subsequent read allows distinguishing identical retries (which return the original committed record) from conflicting payload mismatches (`IDEMPOTENCY_CONFLICT`).
- **Where Relay uses it:** `backend/src/modules/messages/repository.js` in `createDirectMessageWithIdempotency`.
- **Why this approach was chosen:** It completely eliminates race conditions where simultaneous identical or conflicting client sends both observe "record not found" and both attempt insertion, triggering unhandled unique constraint errors.
- **Trade-offs / Alternatives:** An application-level read-before-write check (`findById` then `insert`) is vulnerable to concurrency race conditions. Explicit table or advisory locks introduce unnecessary lock contention and latency. `ON CONFLICT (id) DO NOTHING` provides non-blocking, atomic resolution.

### 2. Unicode Code Points vs. JavaScript UTF-16 Code Units
- **Explanation:** Standard JavaScript strings use UTF-16 code units where surrogate pairs (e.g. emojis like `'🚀'`) occupy a `.length` of 2. In contrast, PostgreSQL's `length()` function counts Unicode characters (code points), where `'🚀'` has a length of 1.
- **Where Relay uses it:** `backend/src/ws/validator.js` inside `sendMessagePayloadSchema`.
- **Why this approach was chosen:** Validating with `[...val].length <= 4000` accurately counts Unicode code points, perfectly mirroring PostgreSQL's `CHECK (length(trim(content)) BETWEEN 1 AND 4000)` constraint without rejecting valid multi-byte emojis or allowing payloads that overflow the database column.

### 3. Strict Schema Validation (`.strict()`)
- **Explanation:** By default, Zod schemas strip unmodeled properties rather than rejecting them. Using `.strict()` on object schemas forces validation to fail if any unexpected property (such as deprecated or ambiguous `messageId` aliases alongside `id`) is provided.
- **Where Relay uses it:** `sendMessagePayloadSchema` in `backend/src/ws/validator.js`.
- **Why this approach was chosen:** It ensures client payloads adhere strictly to the approved protocol contract and prevents ambiguity.

### 4. Independence of Persistence, Sender ACK, and Recipient Notification
- **Explanation:** Database persistence is the sole authoritative transaction. Once a message row commits to PostgreSQL:
  - The message is permanent and durable.
  - Sender ACK delivery is attempted over the originating socket; if the sender has already closed or dropped, the drop is caught and logged, but does not rollback or abort processing.
  - Recipient notification proceeds independently to all open local recipient sockets (`readyState === WebSocket.OPEN`).
- **Where Relay uses it:** `backend/src/ws/gateway.js` in the `send_message` event handler.
- **Why this approach was chosen:** Decoupling ensures that network drops on the sender or recipient side cannot corrupt database state or cause unhandled exceptions.

### 5. Safe Synchronous and Asynchronous WebSocket Sending
- **Explanation:** The `ws` library can throw synchronously if a socket is in an invalid state during `ws.send()`, or emit an error asynchronously via the completion callback `ws.send(data, (err) => ...)`.
- **Where Relay uses it:** `backend/src/ws/gateway.js` in the `sendWsSafe` utility.
- **Why this approach was chosen:** Guarding both synchronous try/catch blocks and asynchronous completion callbacks prevents uncaught exceptions from bubbling up to the event loop.

---

## 3. Architecture and execution flow

### Execution Flow for `send_message`:
1. **Client Frame:** Sender sends JSON frame `{"type":"send_message", "requestId":"uuid", "payload":{"id":"uuid", "to":"uuid", "content":"text"}}`.
2. **Envelope & Payload Validation:** Gateway validates envelope schema, then strictly validates payload schema with `sendMessagePayloadSchema.safeParse`.
3. **Rate Limiting:** Gateway calls `consumeRateLimit` on Redis key `relay:ratelimit:message_send:user:${senderId}` (30 sends per 60s window).
4. **Domain Service Orchestration:** `messagesService.sendDirectMessage` verifies target participant exists via `usersService.getById(to)` and asserts `to !== senderId`.
5. **Atomic Repository Insertion:** `messagesRepository.createDirectMessageWithIdempotency` executes `INSERT INTO messages ... ON CONFLICT (id) DO NOTHING RETURNING ...`.
   - If row returned: returns `{ status: 'inserted', message: row }`.
   - If no row returned: queries row by `id`. If `sender_id`, `receiver_id`, and `content` match, returns `{ status: 'idempotent_duplicate', message }`. If mismatched, throws `AppError(409, IDEMPOTENCY_CONFLICT)`.
6. **Direct Sender ACK:** Gateway formats `{ type: "ack", requestId, payload: { event: "send_message", status: "accepted", messageId } }` and dispatches via `sendWsSafe` to sender socket if open.
7. **Recipient Delivery:** If not a duplicate, gateway resolves sender display name (cached on `ws.userName`, with fallback `'Unknown'`), formats `receive_message` frame, and dispatches to all open recipient sockets registered in `connectionManager`.

### Invariants:
- `messages.id` is client-generated and authoritative.
- `sender_id` is derived strictly from authenticated socket state (`ws.userId`), never from untrusted client payloads.
- `delivered_at` remains `null` in this task.
- Duplicate identical retries return accepted ACKs without creating duplicate rows or sending duplicate notifications.

---

## 4. Implementation decisions

| Decision | Reason | Alternatives considered | Consequence |
|---|---|---|---|
| Atomic `ON CONFLICT (id) DO NOTHING` in SQL | Guarantees non-blocking idempotency and eliminates race conditions under high concurrency | Read-before-write check (`findById` then `insert`) | Concurrent requests with the same ID cannot produce unhandled unique constraint violations |
| Strict Zod schema (`.strict()`) on payload | Prevents ambiguous payloads containing both `id` and `messageId` aliases | Default Zod strip behavior | Malformed or alias-bearing payloads are immediately rejected with `VALIDATION_ERROR` |
| Lazy display-name caching on `ws.userName` with fallback | Keeps JWT payloads minimal while avoiding redundant database lookups on every send | Including name in JWT, or querying database on every message send | Handshakes stay fast, sends are efficient, and name lookup glitches fail safely to `'Unknown'` without dropping messages |
| Decoupled ACK and recipient notification | Message persistence is durable; transport delivery is best-effort | Coupling recipient delivery to sender ACK delivery | Sender socket termination does not prevent recipient notification; recipient disconnect does not abort sender ACK |
| `sendWsSafe` wrapping sync try/catch and async callback | Robust error handling for `ws.send` operations | Bare `ws.send()` calls | No uncaught socket error crashes the Node process |

---

## 5. Debugging journal

### Issue 1: Cumulative smoke test connection failure after re-mounting gateway
- **Symptom:** In `smoke.js`, Section 12 test failed on `assert(connectionManager.getUserConnectionCount(userDirectA.id) === 1)` with `connectionManager` count remaining 0.
- **Evidence/Error:** Client connected but server socket was never registered.
- **Root cause:** In Section 11, forced shutdown tests repeatedly called `closeWebSocketGateway()` followed by `createWebSocketGateway({ server })`. `server.on('upgrade')` listeners accumulated across multiple calls because `closeWebSocketGateway` did not unbind the upgrade handler from `server`. When an upgrade request arrived, the stale closed WebSocketServer attempted protocol upgrade and destroyed the socket.
- **Fix:** Added `currentServer` and `currentUpgradeHandler` tracking in `backend/src/ws/gateway.js`. `createWebSocketGateway` unbinds any previous listener, and `closeWebSocketGateway` cleanly calls `currentServer.removeListener('upgrade', currentUpgradeHandler)`.
- **What I learned:** When managing an ephemeral test server with multiple lifecycle phases, module-level event listeners on long-lived event emitters like `http.Server` must be explicitly unbound.

### Issue 2: Variable shadowing in `smoke.js`
- **Symptom:** `SyntaxError: Identifier 'userA' has already been declared`.
- **Evidence/Error:** Node reported `userA` was declared in an earlier scope within `runSmokeTests`.
- **Root cause:** Variable identifiers `userA`, `userB`, `tokenA`, `tokenB` were declared in Section 7 of `smoke.js`.
- **Fix:** Renamed Section 12 variables to `userDirectA`, `userDirectB`, `tokenDirectA`, `tokenDirectB`, `wsDirectA`, `wsDirectB`.
- **What I learned:** Keep test fixture variable scopes unique and descriptive within cumulative test scripts.

---

## 6. Verification evidence

All checks executed via `npm run smoke` in `backend/scripts/smoke.js`. All 335 cumulative assertions passed cleanly:

| Check | Command / Scenario | Expected result | Actual result | Status |
|---|---|---|---|---|
| Static Syntax Checks | `node --check` across modified and new files | Zero syntax errors | Exit code 0 | **Passed** |
| Positive Send & ACK | User A sends `send_message` to User B | Direct accepted ACK with `messageId` | ACK received with status `accepted` and matching `requestId` | **Passed** |
| PostgreSQL Persistence | `SELECT * FROM messages WHERE id = $1` | Row persisted with exact content and null `delivered_at` | Exactly 1 row persisted with `delivered_at = null` | **Passed** |
| Same-Instance Notification | User B listens for `receive_message` | Notification received with sender display name and ISO timestamp | Notification received matching sent content and `from: userA.id` | **Passed** |
| Multiple Recipient Sockets | User B has 2 active connections | Both sockets receive the `receive_message` frame | Both sockets received identical notification frame | **Passed** |
| Content Spacing Preservation | Content with leading/trailing spaces | Preserved exactly without silent trimming | PostgreSQL row matched exact spaces | **Passed** |
| Unicode Code Points & Emojis | Content with multi-byte emojis and 4,000 code points | Accepted and delivered intact; 4,001 code points rejected | 4,000 code points accepted; 4,001 code points rejected with `VALIDATION_ERROR` | **Passed** |
| Empty / Whitespace-Only Content | Content empty or only whitespace | Rejected with `VALIDATION_ERROR` | Both rejected with `VALIDATION_ERROR` | **Passed** |
| Strict Zod Validation | Payloads with extra fields or `id` + `messageId` | Rejected with `VALIDATION_ERROR` | Both rejected with `VALIDATION_ERROR` | **Passed** |
| Target Authorization | Self-message or nonexistent recipient UUID | 400 `VALIDATION_ERROR` and 404 `NOT_FOUND` | Both rejected with approved canonical codes | **Passed** |
| User Rate Limiting | 31st send in 60s window | Rejected with 429 `RATE_LIMITED` | Rejected with `RATE_LIMITED` | **Passed** |
| Redis Outage During Send Rate Limit | Simulated Redis failure during rate check | Returns `DEPENDENCY_UNAVAILABLE`, no DB row, no ACK, no recipient notification | Error code `DEPENDENCY_UNAVAILABLE`, 0 rows in DB, 0 notifications, no success ACK | **Passed** |
| Sequential Idempotency | Identical retry with same `id` | Accepted ACK, no second DB row, no duplicate notification | Exactly 1 DB row, accepted ACK, duplicate notification suppressed | **Passed** |
| Conflicting Idempotency | Retry reusing `id` with different content | Rejected with 409 `IDEMPOTENCY_CONFLICT` | Rejected with `IDEMPOTENCY_CONFLICT`; DB content preserved | **Passed** |
| Concurrent Identical Idempotency | Simultaneous identical sends (`Promise.all`) | Both accepted; exactly 1 DB row; exactly one recipient notification | Both accepted; exactly 1 row in DB; exactly 1 notification emitted | **Passed** |
| Concurrent Conflicting Idempotency | Simultaneous conflicting sends (`Promise.all`) | 1 accepted, 1 `IDEMPOTENCY_CONFLICT`; 1 DB row | 1 accepted, 1 `IDEMPOTENCY_CONFLICT`; exactly 1 DB row | **Passed** |
| Deterministic Sender Disconnect | Sender socket terminated immediately after DB commit before ACK | Message committed; recipient receives exactly one notification | Exactly 1 message row in PostgreSQL; recipient received exactly 1 notification | **Passed** |
| Recipient Disconnect During Notification | Recipient socket terminated before delivery | Gateway logs warning; sender ACK succeeds; DB committed | Sender ACK received; DB intact | **Passed** |
| Display-Name Fallback | Simulated `usersService.getById` error | Notification uses fallback `'Unknown'`; send succeeds | Notification name was `'Unknown'`; send succeeded | **Passed** |
| Database Persistence Failure | Simulated DB query error | Returns structured `INTERNAL_ERROR`, no ACK, no recipient notification, no DB row | Error envelope `INTERNAL_ERROR`, 0 DB rows, 0 notifications, no success ACK | **Passed** |
| Cumulative Smoke Suite | `npm run smoke` | All earlier tests + Section 12 pass | 345/345 assertions passed | **Passed** |

---

## 7. Questions and unresolved points
- **Questions answered:**
  - Does PostgreSQL's `ON CONFLICT (id) DO NOTHING` suffice for concurrency? Yes, it prevents unique constraint crashes and allows the secondary SELECT to safely resolve identical vs. conflicting retries.
  - Does `ws.send` need both synchronous and asynchronous protection? Yes, catching both synchronous throws and callback errors makes transport operations fully non-crashing.
- **Still unclear:** None for TASK-009.
- **Blockers or follow-up decisions:** Cross-instance recipient routing belongs to TASK-010 (Redis Pub/Sub).

---

## 8. Self-assessment
- **Can I explain the implementation without reading the code?** Yes: the inbound JSON envelope is validated, rate-limited against Redis, routed to `messagesService` which validates the recipient and calls `messagesRepository.createDirectMessageWithIdempotency`. The repository uses `ON CONFLICT (id) DO NOTHING` to atomically insert or detect duplicate/conflict. On commit, direct sender ACK and recipient notifications are dispatched independently.
- **Can I trace an event through the system?** Yes, from raw TCP frame through Zod validation, Redis rate-limiting, PostgreSQL insertion, direct ACK, and local socket notification.
- **Can I explain the important failure modes?** Yes: Redis outage (fails closed 503), duplicate ID conflict (409), target nonexistent (404), self-send (400), rate limit exceeded (429), DB persistence failure (500 structured error), and transport drop resilience.

---

## 9. Next learning targets
- Redis Pub/Sub subscriber lifecycle and cross-instance routing (`TASK-010`).
- Fan-out to multi-node backend topologies.
- Reconnect delivery reconciliation and delivery state transitions (`TASK-017`).

---

## 10. Final reflection
- **Most important thing learned:** Decoupling durable state commits from transient network delivery is the cornerstone of resilient real-time architecture. Persistence must always be the transaction boundary, and network delivery over WebSockets must be best-effort and isolated from storage outcomes.
- **Mistake or misconception corrected:** Realized that `http.Server` listeners accumulate when servers/gateways are instantiated multiple times in test suites, requiring explicit unbinding of upgrade listeners on close and re-mount.
- **What I would do differently next time:** Always maintain an explicit reference to bound event handlers on shared event emitters to facilitate seamless teardown and re-instantiation in integration test environments.
