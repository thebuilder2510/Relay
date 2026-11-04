# TASK-008: WebSocket Gateway Foundation Learning Record

## 1. Task outcome
- **Goal:** Implement the WebSocket gateway foundation on the shared Node HTTP server, including pre-upgrade authentication, Origin validation, Redis-backed handshake rate limiting, simultaneous connection caps, frame size bounds, event envelope validation, JWT expiry lifecycle management, and bounded graceful shutdown.
- **Final status:** Passed verification
- **Related specifications:** `WEBSOCKET_SPEC.md` (Sections 1, 2, 3, 5, 10, 11, 17, 18), `PROJECT_SPEC.md` (Section 2.2), `ARCHITECTURE.md` (Section 4), `TEST.md`.

## 2. Concepts learned

### Concept 1: Pre-Upgrade Security and Protocol Switching
- **Explanation in my own words:** WebSockets initiate as standard HTTP `GET` requests with `Upgrade: websocket` headers. The Node.js `http.Server` emits an `'upgrade'` event `(request, socket, head)` before any WebSocket protocol handshake occurs. At this point, the raw TCP socket is still speaking HTTP. By executing all authentication, Origin verification, and rate limiting during this phase, any rejected request can be answered with a standard HTTP status (e.g. 401 Unauthorized, 403 Forbidden, 429 Too Many Requests, or 503 Service Unavailable) and terminated via `socket.destroy()` before `101 Switching Protocols` ever happens. This avoids creating unauthenticated WebSocket objects or allocating server resources for invalid clients.
- **Where Relay uses it:** `backend/src/ws/gateway.js` (`handleUpgrade`).
- **Why this approach was chosen:** Provides defense-in-depth at the transport boundary and guarantees that untrusted clients never cross into the WebSocket state machine.

### Concept 2: Handshake Timeout and Explicit Socket Destruction
- **Explanation in my own words:** Node's `socket.setTimeout(ms)` does not automatically close or destroy a socket when inactivity occurs; it merely emits a `'timeout'` event. To prevent slowloris handshake attacks from holding TCP sockets open indefinitely, a timeout handler `socket.once('timeout', () => socket.destroy())` must be explicitly attached. Once the upgrade completes or fails, the timeout must be cleared (`socket.setTimeout(0)`) so normal WebSocket keepalive/timeout semantics can take over.
- **Where Relay uses it:** `backend/src/ws/gateway.js`.
- **Why this approach was chosen:** Eliminates socket leaks and protects against connection exhaustion during handshakes.

### Concept 3: Handshake Rate Limits vs Simultaneous Connection Caps
- **Explanation in my own words:** Handshake attempt limits (Redis-backed) and simultaneous connection limits (process-local) defend against two distinct threats:
  - **Handshake Attempt Limits**: Mitigate credential stuffing and connection flooding. The IP bucket (30 attempts / 60s) is charged *first*, ensuring failed authentication attempts consume IP quota. The user bucket (10 attempts / 60s) is charged *only after* cryptographic JWT verification succeeds. Both counters fail closed with HTTP 503 if Redis is unavailable.
  - **Simultaneous Connection Caps**: Defend process memory against resource exhaustion from long-lived connections. Caps are enforced locally (maximum 5 connections per user, maximum 20 connections per IP).
- **Where Relay uses it:** `backend/src/ws/gateway.js` and `backend/src/core/middleware/rateLimiter.js`.
- **Why this approach was chosen:** Separates transient connection attempt rate-limiting from persistent resource allocation limits.

### Concept 4: Client IP Resolution & IPv4-Mapped IPv6 Normalization
- **Explanation in my own words:** On dual-stack operating systems (such as Windows), IPv4 connections from localhost or local networks often appear in IPv4-mapped IPv6 format (`::ffff:127.0.0.1`). If raw socket addresses are used directly without normalization, rate-limit keys become fragmented between `127.0.0.1` and `::ffff:127.0.0.1`. Normalizing `::ffff:x.x.x.x` to `x.x.x.x` ensures consistent IP identification while respecting explicit proxy trust (`TRUST_PROXY`).
- **Where Relay uses it:** `backend/src/core/utils/ip.js` (`getClientIp`).
- **Why this approach was chosen:** Prevents rate-limit key fragmentation and respects deployment proxy topology.

### Concept 5: JWT Socket Lifetime and Close Code 4001
- **Explanation in my own words:** In Relay V1, JWT tokens have a lifetime of 24 hours without refresh tokens. When a WebSocket upgrades, the server records the token's `exp` timestamp and schedules a close timer for $\Delta t = (\text{exp} \times 1000) - \text{Date.now()}$. When the timer fires, the socket is closed with code `4001` and reason `'AUTH_EXPIRED'`. This prevents stale, expired credentials from keeping persistent sockets open indefinitely.
- **Where Relay uses it:** `backend/src/ws/gateway.js`.
- **Why this approach was chosen:** Enforces credential expiry on long-lived persistent connections.

### Concept 6: Common Event Envelope and Structured Protocol Errors
- **Explanation in my own words:** Inbound WebSocket frames must conform to a standard JSON envelope: `{ "type": "event_name", "requestId": "uuid", "payload": {} }`. If JSON parsing fails, the server responds with an error frame (`INVALID_JSON`) with `requestId: null` and keeps the connection open. If the envelope is malformed or event name is not snake_case, the server returns `VALIDATION_ERROR`. If the event name is unrecognized, it returns `UNKNOWN_EVENT` preserving the client's `requestId`.
- **Where Relay uses it:** `backend/src/ws/validator.js` and `backend/src/ws/gateway.js`.
- **Why this approach was chosen:** Provides predictable, correlated client error feedback across all asynchronous events.

### Concept 7: Bounded Graceful Shutdown
- **Explanation in my own words:** When the server shuts down (e.g. `SIGTERM`), WebSockets cannot simply be dropped abruptly. The gateway sets `isShuttingDown = true` to immediately reject new upgrades with 503, sends close code `1001` ('Server shutting down') to all active connections, waits for a bounded grace period (up to 2000ms) to allow clients to cleanly acknowledge the close frame, forcefully terminates any remaining sockets (`terminate()`), and finishes closing the `WebSocketServer`.
- **Where Relay uses it:** `backend/src/ws/gateway.js` (`closeWebSocketGateway`) and `backend/src/index.js`.
- **Why this approach was chosen:** Guarantees clean client disconnect notification while ensuring the server process terminates deterministically without hanging.

## 3. Architecture and execution flow
- **Entry point:** HTTP upgrade request to `GET /ws` on shared Node HTTP server.
- **Lifecycle & Execution Flow:**
  1. Node HTTP server emits `'upgrade'` event.
  2. `handleUpgrade` sets 10-second handshake timeout with explicit `socket.destroy()` on timeout.
  3. Checks `isShuttingDown`: if true, returns HTTP 503.
  4. Checks `url.pathname === '/ws'`: if false, returns HTTP 404.
  5. Checks `isAllowedOrigin(origin)`: if untrusted or missing, returns HTTP 403.
  6. Resolves client IP via `getClientIp(req)` with IPv4 normalization.
  7. Charges Redis IP rate limit bucket (`30/60s`): if over limit, returns HTTP 429; if Redis fails, returns HTTP 503.
  8. Enforces simultaneous IP cap (`connectionManager.getIpConnectionCount(clientIp) < 20`): if reached, returns HTTP 429.
  9. Inspects query params: if `?token=` present, returns HTTP 401 (query tokens strictly prohibited).
  10. Parses `token` cookie via `extractTokenFromCookie(req.headers.cookie)`: if missing or duplicate, returns HTTP 401.
  11. Verifies JWT signature and claims via `verifyToken(token)`: if invalid or expired, returns HTTP 401.
  12. Charges Redis user rate limit bucket (`10/60s`) for verified user: if over limit, returns HTTP 429; if Redis fails, returns HTTP 503.
  13. Enforces simultaneous user cap (`connectionManager.getUserConnectionCount(userId) < 5`): if reached, returns HTTP 429.
  14. Removes handshake timeout, upgrades protocol via `wss.handleUpgrade`.
  15. Emits `'connection'`:
      - Assigns random connection UUID (`ws.id`).
      - Sets metadata (`ws.userId`, `ws.clientIp`, `ws.tokenExp`).
      - Registers socket in `connectionManager`.
      - Schedules JWT expiry timer (`ws.close(4001, 'AUTH_EXPIRED')`).
      - Configures frame size ceiling (65,536 bytes via `maxPayload`).
      - Attaches `message` handler parsing JSON and validating envelope via Zod.
      - Attaches idempotent `close` and `error` cleanup handlers.

## 4. Implementation decisions
| Decision | Reason | Alternatives considered | Consequence |
|---|---|---|---|
| Share existing HTTP server via `noServer: true` | Eliminates port management complexity and adheres strictly to specification. | Opening a secondary listening HTTP server on another port. | Seamless single-port operation alongside Express. |
| Reject upgrades with raw HTTP status before `101` | Avoids allocating WebSocket resources or triggering connection handlers for unauthorized callers. | Upgrading socket then immediately closing with WS close frame. | Prevents denial-of-service and provides standard HTTP status codes. |
| Explicit `socket.destroy()` on timeout | Node `socket.setTimeout` only emits an event; explicit destruction is required. | Assuming `setTimeout` automatically closes the socket. | Eliminates socket resource leaks during stalled handshakes. |
| IP rate-limit charged before JWT verification | Protects CPU against expensive Argon2 / crypto operations and failed auth attacks. | Charging user bucket first or skipping IP limits. | Failed handshakes consume attacker IP quota; unverified users cannot be used to DOS legitimate accounts. |
| In-memory connection manager for local sockets | Maps `userId -> Set<WebSocket>` for local event routing without conflating with global presence truth. | Using Redis for every local socket lookup or using local map as global presence truth. | High performance local dispatch without violating presence architecture. |
| Bounded grace period during shutdown | Allows active clients to receive close frame 1001 while ensuring server process exits within bounded time. | Infinite wait for client close or abrupt socket termination. | Predictable graceful termination without hanging. |

## 5. Debugging journal
- **Symptom 1:** JWT expiry test threw unhandled rejection because token was rejected immediately during handshake.
  - *Evidence:* Test used `signToken(wsUser.id, '250ms')`. Handshake failed with HTTP 401 `UNAUTHENTICATED`.
  - *Root Cause:* In RFC 7519, JWT `exp` is a Unix timestamp in whole seconds (`NumericDate`). Specifying `'250ms'` resulted in `exp` being set to the current second or already expired by the time verification executed.
  - *Fix:* Configured test-only token lifetime to `'1s'` (`signToken(wsUser.id, '1s')`), which provides a valid initial second for handshake and cleanly triggers close code `4001` within ~900ms.
- **Symptom 2:** Local connection unregistration assertion failed immediately after client `ws.close()`.
  - *Evidence:* Asserting `getUserConnectionCount === 0` immediately after client `'close'` event failed.
  - *Root Cause:* The client's `close` event fires upon sending/receiving the close handshake, but on loopback, the server socket cleanup handler runs on the next tick.
  - *Fix:* Added a 50ms wait in the smoke test to allow the server event-loop to complete the local socket unregistration.
- **Symptom 3:** IP handshake rate-limiting check failed to return 429 after pre-setting Redis key.
  - *Evidence:* Redis key `relay:ratelimit:ws_handshake:ip:127.0.0.1` was set, but server did not hit rate limit.
  - *Root Cause:* Node.js on Windows dual-stack network interfaces provides IPv4-mapped IPv6 address `::ffff:127.0.0.1` as `remoteAddress`.
  - *Fix:* Implemented `normalizeIp` in `ip.js` to strip `::ffff:` prefix, ensuring canonical IPv4 address representation across direct and loopback connections.

## 6. Phase 1 verification evidence
| Check | Command / Action | Expected Result | Actual Result | Status |
|---|---|---|---|---|
| Static Syntax Checks | `node --check` across ws gateway, env, ip, origin, and rateLimiter | Zero syntax errors | All files passed cleanly | Passed |
| Missing Token Cookie | Connect to `GET /ws` without cookie | Pre-upgrade rejection with HTTP 401 | Rejected with HTTP 401 | Passed |
| Query Parameter Token | Connect to `GET /ws?token=...` without cookie | Pre-upgrade rejection with HTTP 401 | Rejected with HTTP 401 | Passed |
| Malformed Token | Connect to `GET /ws` with invalid JWT cookie | Pre-upgrade rejection with HTTP 401 | Rejected with HTTP 401 | Passed |
| Untrusted Origin | Connect to `GET /ws` with `Origin: http://untrusted.com` | Pre-upgrade rejection with HTTP 403 | Rejected with HTTP 403 | Passed |
| Missing Origin | Connect to `GET /ws` without Origin header | Pre-upgrade rejection with HTTP 403 | Rejected with HTTP 403 | Passed |
| Non-WebSocket Path | Connect to `GET /non-ws-path` | Pre-upgrade rejection with HTTP 404 | Rejected with HTTP 404 | Passed |
| Authenticated Upgrade | Connect to `GET /ws` with valid cookie and allowed Origin | Upgrades successfully to WebSocket (`101 Switching Protocols`) | Connected, socket open, registered in manager | Passed |
| Frame Size Limit | Send message frame > 65,536 bytes | Server closes socket with code 1009 (Message Too Big) | Closed with code 1009 | Passed |
| Unregistration on Close | Close socket | Connection removed from `connectionManager` | Active count drops to 0 | Passed |
| Malformed JSON Frame | Send invalid JSON text to open socket | Returns error frame `{ code: 'INVALID_JSON', requestId: null }` | Returned INVALID_JSON error; socket remained open | Passed |
| Invalid Envelope Schema | Send frame missing `requestId` | Returns error frame `{ code: 'VALIDATION_ERROR' }` | Returned VALIDATION_ERROR error | Passed |
| Invalid Event Naming | Send frame with non-snake_case `type` | Returns error frame `{ code: 'VALIDATION_ERROR' }` | Returned VALIDATION_ERROR error | Passed |
| Unknown Event Type | Send valid envelope with unknown `type` | Returns error frame `{ code: 'UNKNOWN_EVENT' }` preserving `requestId` | Returned UNKNOWN_EVENT with matching requestId | Passed |
| JWT Expiry Closure | Connect using short-lived test token (1s) | Socket automatically closes with code `4001` and reason `'AUTH_EXPIRED'` | Closed with 4001 / AUTH_EXPIRED; unregistered | Passed |
| Simultaneous User Cap | Open 5 connections for same user, attempt 6th | 6th connection rejected with HTTP 429 | Rejected with HTTP 429 | Passed |
| User Handshake Rate Limit | Exceed 10 handshake attempts for user | Returns HTTP 429 | Rejected with HTTP 429 | Passed |
| IP Handshake Rate Limit | Exceed 30 handshake attempts for IP | Returns HTTP 429 | Rejected with HTTP 429 | Passed |
| Redis Outage Fail-Closed | Simulate Redis error during handshake | Returns HTTP 503 `Service Unavailable` | Rejected with HTTP 503 | Passed |
| Handshake Timeout Destruction | Stalled handshake exceeding timeout | Server explicitly destroys raw TCP socket | Raw socket destroyed on timeout | Passed |
| Simultaneous IP Cap | Exceed `WS_MAX_CONNECTIONS_PER_IP` | 3rd connection on limit=2 rejected with HTTP 429 | Rejected with HTTP 429 | Passed |
| TRUST_PROXY Disabled | Forwarded header with `TRUST_PROXY=false` | Returns remote socket IP, ignoring forwarded header | Returned 127.0.0.1 | Passed |
| TRUST_PROXY Enabled | Forwarded header with `TRUST_PROXY=true` | Returns client IP from forwarded header | Returned 203.0.113.195 | Passed |
| TRUST_PROXY Single Hop | Multiple IPs with `TRUST_PROXY=1` | Returns trusted client IP 1 hop from right | Returned 198.51.100.1 | Passed |
| Unverified JWT Quota Safety | Handshake with invalid/unverified JWT | User rate-limit bucket remains uncharged | Redis user key verified absent/null | Passed |
| Graceful Shutdown Socket Code | Trigger gateway graceful shutdown | Active sockets receive close code 1001 with 'Server shutting down' | Received code 1001 / 'Server shutting down' | Passed |
| Post-Shutdown Rejection | New upgrade attempt during/after shutdown | Returns HTTP 503 `Service Unavailable` | Rejected with HTTP 503 | Passed |
| Forced Shutdown Termination | Client refuses close frame handshake | Server terminates socket after bounded grace period and clears registry | Terminated cleanly; 0 sockets remain; no hang | Passed |
| Cumulative Smoke Suite | `npm run smoke` | Runs 11-section cumulative smoke test suite | All 282 assertions passed | Passed |

## 7. Knowledge gaps, questions, and next targets
- **Knowledge gaps:** None.
- **Next learning targets:** TASK-009: Direct Message Delivery and ACKs over WebSocket.

## 8. Final reflection
TASK-008 successfully implemented the WebSocket gateway foundation on the shared HTTP server. Pre-upgrade security guarantees that unauthorized callers, disallowed origins, and rate-limit abusers are repelled with standard HTTP error codes before protocol upgrade occurs. The local connection registry cleanly coordinates active sockets on this instance without conflating local state with global presence. Event envelope validation and JWT expiry timers provide a robust foundation for implementing direct message delivery in TASK-009.
