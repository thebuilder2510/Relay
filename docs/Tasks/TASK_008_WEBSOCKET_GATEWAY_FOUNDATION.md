# TASK-008: WebSocket Gateway Foundation

**Status:** Not started  
**Task type:** Phase 1 implementation  
**Learning record:** `docs/learning/TASK_008.md`

## Objective

Create the WebSocket gateway on the existing Node HTTP server, including pre-upgrade authentication/security checks, protocol validation, connection limits, lifecycle management, and local socket registration. Do not implement messaging, presence leases, or Pub/Sub here.

## Hard dependencies

- TASK-003: Express/HTTP server, validated configuration, Redis clients, error handling, and graceful-shutdown foundation.
- TASK-004: shared JWT verification and expiry helpers.
- TASK-005: Cookie authentication, Origin/CSRF conventions, and Redis-backed rate limiting.

TASK-006 is not a dependency.

## Canonical configuration

Use the approved configuration names and values:

```env
JWT_EXPIRES_IN=24h
WS_MAX_CONNECTIONS_PER_USER=5
WS_MAX_CONNECTIONS_PER_IP=20
WS_HANDSHAKE_TIMEOUT_MS=10000
WS_MAX_FRAME_BYTES=65536
```

The production JWT default remains 24 hours. Smoke tests may override `JWT_EXPIRES_IN` in an isolated test environment to verify expiry behavior without waiting 24 hours. Do not change the production default.

Handshake attempt limits are separate from simultaneous connection caps:

- 10 attempts per user bucket per 60 seconds.
- 30 attempts per IP per 60 seconds.
- Failed attempts count in the IP bucket.
- A parseable but unverified JWT subject may be used only as a rate-limit bucket key, never as authenticated identity.
- Both counters use shared Redis state and fail closed with `503 DEPENDENCY_UNAVAILABLE` when Redis is unavailable.

Resolve client IP according to the approved `TRUST_PROXY=false` default and explicit trusted-proxy configuration. Never blindly trust forwarded headers.

## Requirements and scope

1. Attach the `ws` server to the same Node HTTP server and port used by Express. Do not create a second listening HTTP server.
2. Handle the HTTP upgrade request and perform all checks before switching protocols:
   - Validate request Origin against the configured frontend-origin allowlist.
   - Parse the `token` cookie; do not accept tokens in query parameters.
   - Verify JWT signature, expiration, and payload schema using TASK-004 helpers.
   - Resolve the authenticated user only from the verified JWT.
   - Apply the Redis-backed handshake-attempt limits before upgrade.
   - Enforce simultaneous connection limits of 5 per user and 20 per IP.
   - Enforce the 10-second handshake timeout: set socket timeout on raw upgrade socket and explicitly destroy the socket on timeout; clear the timeout after successful upgrade and on rejection/cleanup.
3. Reject unauthorized or invalid upgrades with an appropriate HTTP status before `101 Switching Protocols` whenever possible.
4. On successful upgrade, assign a cryptographically random connection ID and register the socket in a process-local `Map<userId, Set<WebSocket>>`. This map is for local connection routing only, not global presence truth.
5. Store user ID, connection ID, JWT `exp`, client IP, timers, and cleanup state on the connection.
6. Enforce maximum frame size `65,536` bytes. Parse JSON safely and validate the common event envelope with Zod:
   ```json
   {
     "type": "event_name",
     "requestId": "uuid",
     "payload": {}
   }
   ```
7. Use snake_case event names. Return the documented structured protocol errors for malformed JSON (`INVALID_JSON`), unknown event (`UNKNOWN_EVENT`), and unsupported event (`UNSUPPORTED_EVENT`). Do not dispatch invalid payloads.
8. Schedule socket closure at JWT expiry using close code `4001` and reason `AUTH_EXPIRED`. Clear the expiry timer on every cleanup path.
9. Integrate socket cleanup with graceful shutdown. Stop accepting new upgrades, send close code `1001` to active sockets, wait for a bounded grace period, terminate remaining sockets, clear registry state, and finish WebSocket server shutdown so shutdown cannot hang indefinitely.
10. Ensure cleanup is idempotent and handles close/error during partial initialization.
11. Extend the existing `scripts/smoke.js` with authenticated connection, rejected authentication/Origin, protocol validation, frame limit, connection limit, and test-only expiry checks where safely practical.

## Acceptance criteria

- [ ] WebSocket endpoint uses the same HTTP server and port as Express.
- [ ] Valid authenticated connection upgrades successfully.
- [ ] Invalid/expired token and disallowed Origin are rejected before upgrade.
- [ ] Tokens in query parameters are not accepted.
- [ ] Handshake limits are enforced before upgrade with the approved thresholds.
- [ ] Simultaneous connection caps are enforced independently of handshake attempt limits.
- [ ] Client IP calculation respects explicit proxy-trust configuration.
- [ ] Frame size is capped at 65,536 bytes.
- [ ] Invalid JSON, unknown events, and unsupported events produce the documented protocol errors.
- [ ] JWT expiry closes the socket with `4001` / `AUTH_EXPIRED`.
- [ ] Disconnect, partial initialization failure, and server shutdown clean up local registrations and timers exactly once.
- [ ] Redis unavailability prevents new WebSocket connections and fails closed.
- [ ] The cumulative smoke script covers the gateway; expiry verification uses only a test-environment JWT lifetime override.

## Plan-first gate

Before changing code, the agent must:

1. Inspect the approved specifications and current repository state.
2. Confirm this task agrees with those specifications.
3. Present concrete acceptance criteria and an implementation plan.
4. Identify expected files, HTTP/WebSocket/security effects, and risks.
5. Wait for explicit developer approval before implementation.

If repository state or approved specifications contradict this task, do not guess or silently modify specifications. Explain the conflict and propose the smallest correction.

## Mandatory Phase 1 verification

Keep verification minimal and derived from this task's acceptance criteria:

- Run relevant syntax/import/startup checks.
- Verify valid connection and pre-upgrade rejection for invalid authentication and Origin.
- Verify handshake and simultaneous connection limits using isolated counters/test configuration.
- Verify malformed JSON, unknown/unsupported events, and frame-size rejection.
- Verify JWT expiry closure code/reason with a short-lived test-only token.
- Verify graceful shutdown and idempotent cleanup.
- Run the existing `npm run smoke`.
- Record exact commands and actual results in `docs/learning/TASK_008.md`.
- Do not add a separate persistent smoke script or comprehensive automated test suite.

The only cumulative smoke entry point is `npm run smoke`, backed by `scripts/smoke.js`. Extend that existing script.

## Explicit exclusions

- No direct or group message handlers.
- No Redis Pub/Sub routing.
- No presence leases, heartbeats, online snapshots, or presence events.
- Do not create a second HTTP server or accept query-string JWTs.
- Do not use local-only fallback for shared handshake limits when Redis is unavailable.

## Definition of done

- [ ] Implementation matches approved specifications.
- [ ] Acceptance criteria are verified with actual commands/results.
- [ ] Existing cumulative smoke checks pass.
- [ ] Diff is reviewed for unrelated changes and scope expansion.
- [ ] `docs/learning/TASK_008.md` records actual implementation and verification.
- [ ] Limitations, skipped checks, and unresolved issues are reported honestly.
- [ ] Developer reviews and explicitly accepts the task.

The agent may report the task as ready for developer review. Only the developer can mark it accepted.
