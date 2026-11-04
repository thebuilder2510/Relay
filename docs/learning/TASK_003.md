# TASK-003: Backend Foundation Learning Record

## 1. Task outcome
- **Goal:** Create the Express modular-monolith foundation, shared infrastructure, operational endpoints, reusable security middleware, and the single cumulative smoke-test entry point (`scripts/smoke.js`).
- **Final status:** Passed verification
- **Related specifications:** `PROJECT_SPEC.md`, `ARCHITECTURE.md` (Sections 1–4, 16–18, 23), `API_SPEC.md` (Sections 1, 1.1, 2, 3.15, 4, 5, 7), `TEST.md`.

## 2. Concepts learned

### Concept 1: Centralized Error Mapping & AppError
- **Explanation in my own words:** Domain services and middleware throw structured `AppError` instances with standardized HTTP status codes and domain error codes (e.g. `VALIDATION_ERROR`, `FORBIDDEN`, `IDEMPOTENCY_CONFLICT`). A single centralized error handler catches all errors, logs the internal cause with a correlation ID, and returns a uniform public JSON envelope: `{ error: { code, message, details } }`.
- **Where Relay uses it:** `backend/src/core/errors/appError.js`, `errorCodes.js`, and `errorHandler.js`.
- **Why this approach was chosen:** Prevents leaking database constraint names, stack traces, or credentials to external clients while providing consistent machine-readable error responses.
- **Important trade-offs or alternatives:** Ad hoc try/catch blocks in controllers. Ad hoc error handling leads to inconsistent status codes, leaked internal errors, and duplicated error-mapping logic.

### Concept 2: Atomic Rate Limiting with Redis Lua Scripting & Fail-Closed Invariant
- **Explanation in my own words:** Rate limiting executed via an atomic Lua script that increments a counter and sets expiration conditionally on the first increment (`INCR` + `EXPIRE` + `TTL`) in one atomic step. When Redis fails or stalls, the rate limiter **fails closed** by rejecting requests with `503 DEPENDENCY_UNAVAILABLE` rather than falling back to in-memory counters.
- **Where Relay uses it:** `backend/src/core/middleware/rateLimiter.js`.
- **Why this approach was chosen:** In a scaled environment, in-memory fallbacks allow attackers to bypass limits by spraying requests across instances. Atomic Lua scripting prevents race conditions between incrementing and setting TTL. Bounded timeouts (2s) and disabling Redis offline queue (`enableOfflineQueue: false`) prevent requests from hanging during Redis outages.
- **Important trade-offs or alternatives:** Client-side Redis multi/exec or memory-only rate limiting. Multi/exec requires multiple round-trips; in-memory fallback breaks distributed rate limits.

### Concept 3: Origin Validation vs CORS (CSRF Defense)
- **Explanation in my own words:** CORS only controls cross-origin response reading by frontend scripts; it does NOT prevent browsers from sending state-changing requests with ambient authentication cookies. Origin validation explicitly inspects the `Origin` header on mutating methods (`POST`, `PUT`, `PATCH`, `DELETE`). If the header is absent or does not match `CORS_ORIGIN`, the request is blocked with `403 FORBIDDEN`.
- **Where Relay uses it:** `backend/src/core/middleware/csrf.js`.
- **Why this approach was chosen:** Provides defense against Cross-Site Request Forgery (CSRF) for cookie-authenticated browser requests without requiring complex anti-CSRF token exchanges for standard API calls.
- **Important trade-offs or alternatives:** Synchronizer token pattern (CSRF tokens). Origin checking is stateless, highly performant, and recommended for modern browser APIs when combined with `SameSite` cookies.

### Concept 4: Liveness vs Readiness Probes
- **Explanation in my own words:** Liveness (`/health/live`) answers "Is the Node process alive?". Readiness (`/health/ready`) answers "Are all critical backing dependencies (PostgreSQL and Redis) connected and ready to accept traffic?".
- **Where Relay uses it:** `backend/src/app.js`.
- **Why this approach was chosen:** If PostgreSQL is down, Kubernetes or load balancers should stop routing traffic to the instance without killing the process unnecessarily. Bounded timeouts (2s) ensure readiness checks never hang.
- **Important trade-offs or alternatives:** Single health endpoint. Combining them risks restarting healthy processes when downstream databases experience transient latency.

### Concept 5: Graceful Shutdown with Watchdog Timer
- **Explanation in my own words:** Orderly termination on `SIGTERM`/`SIGINT`. The server stops accepting new connections, drains existing in-flight requests, closes the PostgreSQL pool and Redis connection, and exits with code 0 strictly if all cleanup succeeds. A 10-second watchdog timer terminates with a non-zero exit code if cleanup hangs.
- **Where Relay uses it:** `backend/src/index.js`.
- **Why this approach was chosen:** Guarantees no dropped in-flight requests during rolling deployments and prevents lingering zombie connections in PostgreSQL or Redis.
- **Important trade-offs or alternatives:** Immediate `process.exit(0)`. Causes connection resets, lost database transactions, and client-side 502 errors.

### Concept 6: Comprehensive Sensitive Data Redaction
- **Explanation in my own words:** Sanitizing request and response payloads before logging to guarantee passwords, tokens, cookies, secrets, and database URLs are never written to disk or stdout.
- **Where Relay uses it:** `backend/src/core/utils/logger.js`.
- **Why this approach was chosen:** Preserves security compliance and prevents credential exposure in log aggregation tools.

## 3. Architecture and execution flow
- **Entry point:** `backend/src/index.js` boots HTTP server on `PORT` (default 3000).
- **Request flow:**
  1. Incoming HTTP request passes through `helmet()` and `app.set('trust proxy', parsedTrustProxy)`.
  2. CORS headers applied and validated.
  3. `cookieParser` and `express.json` parse incoming payloads.
  4. Pino HTTP logger assigns correlation ID and logs non-health requests.
  5. State-changing requests run `validateOrigin` (`csrf.js`).
  6. Rate-limited routes check Redis counter via atomic Lua script.
  7. Route handler executes within `asyncHandler`.
  8. Uncaught errors funnel into `errorHandler.js`, mapping to `{ error: { code, message, details } }`.

## 4. Implementation decisions
| Decision | Reason | Alternatives considered | Consequence |
|---|---|---|---|
| Atomic Lua script for rate limiting | Prevents race condition between `INCR` and `EXPIRE`. | Separate Redis commands. | 100% atomic execution in a single Redis round-trip. |
| Disable Redis offline queue (`enableOfflineQueue: false`) | Ensures commands fail immediately when Redis is down instead of hanging requests. | Default buffering. | Bounded fail-fast behavior with `503 DEPENDENCY_UNAVAILABLE`. |
| Mount test routes strictly under `NODE_ENV === 'test'` | Allows automated testing of Origin validation and rate limiting without exposing test hooks in development or production. | Test routes in production or unit-test mocks. | Zero production API surface pollution. |
| Bounded 10s watchdog on graceful shutdown | Prevents process from hanging indefinitely if a connection pool refuses to drain. | Indefinite await. | Process terminates reliably during container orchestration. |
| `TRUST_PROXY=false` default | Prevents client IP spoofing via forged `X-Forwarded-For` headers. | Defaulting to true. | Rate limiter accurately charges true client IP addresses. |

## 5. Debugging journal
- **Issue 1:** Conflicting container `gyan-redis` occupied port 6379 on Docker restart.
  - *Symptom:* `Bind for 0.0.0.0:6379 failed: port is already allocated`.
  - *Root cause:* Docker Desktop boot re-initialized stopped container `gyan-redis`.
  - *Fix:* Executed `docker stop gyan-redis` and recreated containers.
  - *Verification:* `docker compose ps` showed `0.0.0.0:6379->6379/tcp` bound and healthy.

## 6. Phase 1 verification evidence
| Check | Command / Action | Expected Result | Actual Result | Status |
|---|---|---|---|---|
| Static Syntax Checks | `node --check backend/src/index.js` & `app.js` | Valid ES module syntax | Checked without error | Passed |
| Infrastructure Health | `docker compose up -d postgres redis` & `docker compose ps` | Both services healthy | `relay_postgres` and `relay_redis` `Up (healthy)` | Passed |
| Cumulative Smoke Suite | `npm run smoke` (from root) | Runs `scripts/smoke.js` verifying live, ready, docs, origin, rate limits | All 15 assertion checks passed | Passed |
| Health Liveness Probe | `GET /health/live` | 200 `{"status":"ok"}` | 200 `{"status":"ok"}` | Passed |
| Health Readiness Probe | `GET /health/ready` | 200 `{"status":"ready"}` | 200 `{"status":"ready"}` | Passed |
| OpenAPI Documentation | `GET /api/docs/` | 200 Swagger UI reachable | 200 OK | Passed |
| Origin: Valid | `POST /api/v1/test/mutation` with `Origin: http://localhost:5173` | 200 OK | 200 `{"status":"ok"}` | Passed |
| Origin: Untrusted | `POST /api/v1/test/mutation` with `Origin: http://untrusted-site.com` | 403 `FORBIDDEN` | 403 `{"error":{"code":"FORBIDDEN",...}}` | Passed |
| Origin: Missing | `POST /api/v1/test/mutation` with no Origin header | 403 `FORBIDDEN` | 403 `{"error":{"code":"FORBIDDEN",...}}` | Passed |
| Rate Limit: Positive | `GET /api/v1/test/rate-limit` (3 allowed, 4th rejected) | 4th request returns 429 `RATE_LIMITED` + `Retry-After` | Returned 429 with `Retry-After` header | Passed |
| Rate Limit: Fail-Closed | Stopped Redis (`docker compose stop redis`), sent request | 503 `DEPENDENCY_UNAVAILABLE` within 24ms | 503 `DEPENDENCY_UNAVAILABLE` (bounded 24ms) | Passed |
| Readiness: Postgres Outage | Stopped Postgres (`docker compose stop postgres`), queried ready | 503 `DEPENDENCY_UNAVAILABLE` within 31ms | 503 `DEPENDENCY_UNAVAILABLE` (bounded 31ms) | Passed |
| Readiness: Redis Outage | Stopped Redis (`docker compose stop redis`), queried ready | 503 `DEPENDENCY_UNAVAILABLE` within 51ms | 503 `DEPENDENCY_UNAVAILABLE` (bounded 51ms) | Passed |
| Graceful Shutdown: SIGINT | Emitted `SIGINT` to running server | Orderly closure of HTTP, PG pool, Redis client; exit code 0 | Logged clean closures and exited code 0 | Passed |
| Graceful Shutdown: SIGTERM | Emitted `SIGTERM` to running server | Orderly closure of HTTP, PG pool, Redis client; exit code 0 | Logged clean closures and exited code 0 | Passed |

## 7. Knowledge gaps, questions, and next targets
- **Knowledge gaps:** None.
- **Next learning targets:** TASK-004: Authentication Foundation (Argon2id password hashing parameters, JWT signing/verification with expiration, cookie profiles, and authentication middleware).

## 8. Final reflection
TASK-003 established a secure, observable Express modular-monolith foundation. Incorporating the fail-closed Redis rate limiter with atomic Lua scripting, bounded readiness probes, comprehensive log redaction, and strict Origin validation provides a rock-solid security and operational baseline for all upcoming feature tasks.
