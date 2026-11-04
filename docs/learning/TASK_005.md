# TASK-005: Registration, Login and Signout Learning Record

## 1. Task outcome
- **Goal:** Implement the approved signup, signin, and signout endpoints with finalized E.164 phone parsing, raw password code-point policy, cookie security, Origin/CSRF validation, proxy-trust, and Redis rate-limiting policies.
- **Final status:** Passed verification
- **Related specifications:** `API_SPEC.md` (Sections 1, 2, 3.1, 3.2, 3.3, 4, 10), `ARCHITECTURE.md` (Sections 3, 4, 7), `DATABASE.md` (Section 3.1), `TEST.md`.

## 2. Concepts learned

### Concept 1: E.164 Phone Number Validation & Canonical Normalization
- **Explanation in my own words:** An E.164 phone number is an ITU-T international public telecommunication format consisting of a leading `+`, a 1–3 digit country code, and a subscriber number (up to 15 digits). Regex pattern matching cannot verify whether a country dialing code exists or whether a number is possible within that country's numbering plan. Using `libphonenumber-js` allows Relay to strictly reject ambiguous local numbers lacking a `+` country code and normalize formatting variants (e.g. `+1 415 555 2671` -> `+14155552671`) before database lookup, insertion, or rate-limiting.
- **Where Relay uses it:** `backend/src/modules/auth/validator.js` (`phoneSchema`).
- **Why this approach was chosen:** Eliminates duplicate user registrations caused by formatting differences and prevents partitioning rate-limit buckets.

### Concept 2: Unicode Code-Point Password Measurement & Raw Preservation
- **Explanation in my own words:** JavaScript's native string `.length` property counts UTF-16 code units, counting surrogate pairs (astral plane characters like `"🚀"`) as 2. Evaluating `[...password].length` counts Unicode code points (scalar values). This is distinct from user-perceived grapheme clusters (such as emoji with zero-width joiners).
- **Where Relay uses it:** `backend/src/modules/auth/validator.js` (`passwordSchema`) for both signup and signin.
- **Why this approach was chosen:** Enforces the 12–128 character policy accurately for international and emoji-bearing passphrases without trimming, Unicode NFKD normalization, or silent mutation. Preserving raw strings guarantees that users are not locked out due to altered whitespace or encoding conversions. Enforcing it on signin rejects malformed/oversized inputs prior to Argon2 execution.

### Concept 3: Anti-Account Enumeration & Constant-Work Timing Reduction
- **Explanation in my own words:** Returning identical generic 401 error messages (`Invalid phone number or password`) prevents textual enumeration, but an attacker could differentiate valid accounts if a non-existent user returns immediately while an existing user executes Argon2id (~40–80ms). Relay pre-computes a static valid Argon2id dummy hash constant (`DUMMY_ARGON2_HASH`) matching the approved parameters (`19456` KiB, `2` iterations, `1` parallelism). When a user is not found, the service runs `verifyPassword(DUMMY_ARGON2_HASH, password)` before returning 401.
- **Where Relay uses it:** `backend/src/modules/auth/service.js` (`authService.signin`).
- **Why this approach was chosen:** Substantially reduces the timing differential between non-existent user and wrong password responses without adding asynchronous hashing overhead to application startup.

### Concept 4: Privacy-Preserving Keyed HMAC in Redis Rate-Limit Keys
- **Explanation in my own words:** Storing normalized phone numbers directly in Redis keys (e.g. `relay:ratelimit:signup:identifier:+14155552671`) would leak customer PII in Redis `KEYS`, `SCAN`, `MONITOR`, and slow logs. Relay computes a keyed HMAC using a dedicated `RATE_LIMIT_HMAC_SECRET` (`crypto.createHmac('sha256', env.RATE_LIMIT_HMAC_SECRET)`).
- **Where Relay uses it:** `backend/src/modules/auth/routes.js` (`hashRateLimitIdentifier`).
- **Why this approach was chosen:** Protects user privacy in shared infrastructure and preserves cryptographic domain separation (preventing key reuse of `JWT_SECRET`).

### Concept 5: Multi-Dimensional Rate Limiting Execution Order & Fail-Closed Semantics
- **Explanation in my own words:** To defend against denial-of-service and brute force, the middleware executes:
  1. `validateOrigin` (rejects missing/untrusted Origin on mutating requests)
  2. IP rate limiter (charges IP even for invalid inputs)
  3. Zod validation & E.164 normalization
  4. Identifier rate limiter (charges keyed HMAC of normalized E.164)
  5. Controller / Service / Database
- **Where Relay uses it:** `backend/src/modules/auth/routes.js`.
- **Why this approach was chosen:** Flushes malformed requests before expensive CPU-bound Argon2 hashing while still consuming the attacker's IP budget. If Redis times out (> 2s) or is unreachable, the limiter fails closed with `503 DEPENDENCY_UNAVAILABLE`.

## 3. Architecture and execution flow
- **Entry points:**
  - `POST /api/v1/auth/signup`
  - `POST /api/v1/auth/signin`
  - `POST /api/v1/auth/signout`
- **Request Flow (Signup/Signin):**
  1. Client sends POST request.
  2. `validateOrigin` checks `req.headers.origin` against `env.CORS_ORIGIN`.
  3. IP rate limiter increments `relay:ratelimit:<action>:ip:<client_ip>`. Returns 429 if limit exceeded (5 for signup, 10 for signin).
  4. `validate(schema)` runs:
     - Phone is validated via `libphonenumber-js` and normalized to canonical E.164.
     - Password Unicode code-point length is checked (`[...password].length` between 12 and 128).
     - Normalized data is written to `req.body`.
  5. Identifier rate limiter increments `relay:ratelimit:<action>:identifier:<hmac>`. Returns 429 if exceeded.
  6. Controller delegates to `authService`.
  7. Service interacts with `authRepository` and Argon2id/JWT utilities.
  8. Controller sets `token` HTTP-only cookie (`Path=/`, `HttpOnly`, `SameSite=Lax`, `Secure` in production, `maxAge: 24h`) and returns safe user DTO.
- **Request Flow (Signout):**
  1. `validateOrigin` verifies origin.
  2. `authenticateOptional` checks `token` cookie. If valid session exists, sets `req.user`. Expected auth failures (missing/expired/invalid token) fall back safely to unauthenticated.
  3. If authenticated, charges general mutation rate limits (60/user/60s, 120/IP/60s). If unauthenticated, limits are skipped (unmetered, no dedicated counter).
  4. Controller clears cookie via `res.clearCookie('token', { path: '/', httpOnly: true, sameSite: 'lax', secure: env.NODE_ENV === 'production' })` and returns `204 No Content`.

## 4. Implementation decisions
| Decision | Reason | Alternatives considered | Consequence |
|---|---|---|---|
| `[...password].length` code-point measurement | Accurately counts Unicode scalar values for emoji/international characters. | `password.length` (counts UTF-16 code units) or grapheme cluster split. | 11 emoji strings correctly fail; 12 emoji strings correctly pass. Raw string preserved without trimming. |
| Pre-computed static `DUMMY_ARGON2_HASH` | Reduces timing difference between non-existent user and wrong password flows. | Computing dummy hash at startup or on each request. | Eliminates asynchronous application startup delays while maintaining timing mitigation. |
| Specific isolation of `users_number_key` | Only duplicate phone constraint violations map to 409 CONFLICT. | Catching all `23505` PostgreSQL errors. | Other unique/integrity constraints retain proper propagation without mislabeling. |
| Dedicated `RATE_LIMIT_HMAC_SECRET` | Cryptographic domain separation. | Reusing `JWT_SECRET`. | Prevents cross-protocol key reuse and protects PII in Redis. Enforced strictly in production. |
| IP rate limiter before Zod validation | Ensures malformed/invalid requests consume the IP rate-limit bucket. | Validating schema before charging IP. | Prevents attackers from flooding the server with invalid phone numbers without triggering IP rate limits. |

## 5. Debugging journal
- **Symptom 1:** `npm run smoke` failed with `fetch failed Error: connect EACCES 127.0.0.1:3099` when run in standard sandbox mode.
  - *Evidence:* Node `fetch` to ephemeral local HTTP port was blocked by standard sandbox network isolation.
  - *Fix:* Executed `npm run smoke` with `BypassSandbox: true` as required by terminal sandbox rules for network socket communication.
- **Symptom 2:** Multiple smoke runs without key cleanup risked hitting the 900s IP rate-limit threshold prematurely.
  - *Evidence:* Consecutive runs from `127.0.0.1` accumulated counter increments in Redis.
  - *Fix:* Added targeted deletion of `relay:ratelimit:*` keys in the test setup and teardown within `smoke.js`, ensuring isolated test repeatability without touching shared Redis databases.

## 6. Phase 1 verification evidence
| Check | Command / Action | Expected Result | Actual Result | Status |
|---|---|---|---|---|
| Static Syntax Checks | `node --check` across `validator.js`, `dtos.js`, `repository.js`, `service.js`, `controller.js`, `routes.js`, `env.js` | Zero syntax errors | All files passed cleanly | Passed |
| Cumulative Smoke Suite | `npm run smoke` (from root) | Ephemeral server runs 91 assertion checks | All 91 assertions passed | Passed |
| Dummy Hash Validity | `verifyPassword(DUMMY_ARGON2_HASH, DUMMY_ARGON2_PASSWORD)` | Returns `true` | Returned `true` | Passed |
| Missing Origin on Signup | `POST /api/v1/auth/signup` without Origin | Returns HTTP 403 `FORBIDDEN` | Returned 403 `FORBIDDEN` | Passed |
| Untrusted Origin on Signup | `POST /api/v1/auth/signup` with untrusted Origin | Returns HTTP 403 `FORBIDDEN` | Returned 403 `FORBIDDEN` | Passed |
| Phone: Missing Leading `+` | `POST /api/v1/auth/signup` with `"4155552671"` | Returns HTTP 400 `VALIDATION_ERROR` | Returned 400 `VALIDATION_ERROR` | Passed |
| Phone: Impossible Country | `POST /api/v1/auth/signup` with `"+9991234567"` | Returns HTTP 400 `VALIDATION_ERROR` | Returned 400 `VALIDATION_ERROR` | Passed |
| Password: < 12 Code Points | Signup with 11 emoji (`🚀` x 11) | Returns HTTP 400 `VALIDATION_ERROR` | Returned 400 `VALIDATION_ERROR` | Passed |
| Signin Password Length Check | Signin with password < 12 code points | Returns HTTP 400 `VALIDATION_ERROR` | Returned 400 `VALIDATION_ERROR` | Passed |
| Signup: Raw Spaces & Emoji | Signup with `"  raw pass🚀word123  "` | Returns HTTP 201 Created with `{ user }` | Returned 201 with clean user DTO | Passed |
| Signup Cookie Attributes | Inspect `Set-Cookie` on 201 response | Contains `token=`, `HttpOnly`, `Path=/` | Verified cookie attributes | Passed |
| Duplicate Phone Constraint | Second signup with same phone number | Returns HTTP 409 `CONFLICT` specifically for `users_number_key` | Returned 409 `Phone number is already registered` | Passed |
| IP Limit Consumption on Invalid Input | 6th signup from same IP after invalid attempts | Returns HTTP 429 `RATE_LIMITED` with `Retry-After` header | Returned 429 `RATE_LIMITED` | Passed |
| Signin: Non-Existent User | Signin with unregistered phone number | Returns HTTP 401 `UNAUTHENTICATED` with generic message | Returned 401 `Invalid phone number or password` | Passed |
| Signin: Incorrect Password | Signin with registered phone and wrong password | Returns HTTP 401 `UNAUTHENTICATED` with identical generic message | Returned 401 `Invalid phone number or password` | Passed |
| Signin: Happy Path | Signin with registered phone & exact raw password | Returns HTTP 200 with `{ user }` and sets cookie | Returned 200 OK with authenticated user DTO | Passed |
| Signout: Authenticated | `POST /api/v1/auth/signout` with valid token | Clears `token` cookie, returns HTTP 204 | Returned 204 No Content; cookie cleared | Passed |
| Signout: Unauthenticated | `POST /api/v1/auth/signout` with no cookie | Clears cookie, returns HTTP 204 (idempotent, unmetered) | Returned 204 No Content | Passed |
| Rate-Limit PII Privacy | Inspect Redis keys after signup/signin | Keys use `relay:ratelimit:*:identifier:<hex-hmac>`; no phone numbers in keys | Verified all Redis keys contain zero raw phone numbers | Passed |

## 7. Knowledge gaps, questions, and next targets
- **Knowledge gaps:** None.
- **Next learning targets:** TASK-006: User Read Endpoints (`GET /api/v1/auth/me` and `GET /api/v1/users`).

## 8. Final reflection
TASK-005 implemented production-grade authentication workflows adhering strictly to Relay's architecture and security specifications. Phone number parsing eliminates format-based duplicates and partitioning attacks, the code-point measurement protects raw Unicode passwords, the pre-computed static Argon2id dummy hash dampens timing differentials without startup lag, the dedicated HMAC secret protects PII in Redis, and the middleware sequence ensures IP protection even against malformed traffic. All 91 cumulative smoke tests pass cleanly.
