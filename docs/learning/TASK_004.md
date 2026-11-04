# TASK-004: Authentication Foundation Learning Record

## 1. Task outcome
- **Goal:** Implement reusable password hashing, JWT issuance and verification, HTTP authentication middleware, and shared WebSocket token-verification helpers.
- **Final status:** Passed verification
- **Related specifications:** `ARCHITECTURE.md` (Sections 1, 3, 22, 23), `API_SPEC.md` (Sections 1, 2, 7), `DATABASE.md` (Section 3.1), `TEST.md`.

## 2. Concepts learned

### Concept 1: Argon2id Password Hashing Parameters
- **Explanation in my own words:** Argon2id is a hybrid password hashing function combining Argon2d (data-dependent memory access for maximum GPU-cracking defense) and Argon2i (data-independent memory access for side-channel timing attack resistance).
- **Where Relay uses it:** `backend/src/core/utils/password.js` using approved V1 configuration:
  - Memory: `19456` KiB (19 MiB)
  - Time iterations: `2`
  - Parallelism: `1` thread
- **Why this approach was chosen:** Provides industry-leading brute-force defense against custom hardware while bounding server-side memory consumption during concurrent registration and signin bursts.
- **Important trade-offs or alternatives:** bcrypt or PBKDF2. bcrypt lacks memory-hardness and is vulnerable to specialized FPGA/ASIC acceleration; Argon2id forces attackers to allocate substantial physical memory per guess.

### Concept 2: Stateless JWT Security & Single Algorithm Locking (HS256)
- **Explanation in my own words:** Cryptographically signing authentication claims (`{ sub: userId }`) using HMAC-SHA256. The verification logic is explicitly locked to `HS256` (`algorithms: ['HS256']`), refusing `none`, asymmetric, or unexpected algorithm headers.
- **Where Relay uses it:** `backend/src/core/utils/jwt.js`.
- **Why this approach was chosen:** Defends against algorithm-confusion attacks (e.g. attackers switching headers to `none` or using a public key with HMAC). Callers cannot override protected claims (`sub`, `algorithm`, `expiresIn`).
- **Important trade-offs or alternatives:** Asymmetric RS256/Ed25519. In a modular monolith where only Relay issues and verifies its own tokens, symmetric HS256 is faster and simpler without key-distribution complexity.

### Concept 3: HTTP-Only Cookie Profile vs Authorization Header
- **Explanation in my own words:** Delivering the JWT in an HTTP-only `token` cookie (`HttpOnly: true`, `SameSite: Lax`, `Secure: true` in production, `Path: /`).
- **Where Relay uses it:** `backend/src/core/middleware/authenticate.js`.
- **Why this approach was chosen:** Client-side JavaScript running in the browser cannot read or exfiltrate the token via `document.cookie`, mitigating Cross-Site Scripting (XSS) credential theft.
- **Important trade-offs or alternatives:** `Authorization: Bearer <token>` in `localStorage`. `localStorage` is accessible to any third-party script or XSS payload running on the page.

### Concept 4: Shared Cookie Extraction & Duplicate Entry Rejection
- **Explanation in my own words:** A unified parser `extractTokenFromCookie` that inspects raw `Cookie` headers for both Express HTTP requests and raw WebSocket upgrade handshakes. If a malicious client sends duplicate `token` cookies (e.g. `token=abc; token=xyz`), the parser rejects the request with `401 UNAUTHENTICATED` instead of arbitrarily picking one.
- **Where Relay uses it:** `backend/src/core/utils/jwt.js` and `backend/src/core/middleware/authenticate.js`.
- **Why this approach was chosen:** Eliminates divergent authentication behavior between HTTP and WebSockets and prevents cookie-shadowing/smuggling attacks.

### Concept 5: Uniform External Error Envelopes
- **Explanation in my own words:** Mapping all token failures (expired, wrong secret, malformed string, missing claim) to the identical external response `{ error: { code: 'UNAUTHENTICATED', message: 'Invalid or expired token', details: {} } }`.
- **Where Relay uses it:** `backend/src/core/utils/jwt.js`.
- **Why this approach was chosen:** Prevents information leakage regarding internal token state or crypto implementation details to external attackers.

## 3. Architecture and execution flow
- **Entry point:** `authenticate` middleware in `src/core/middleware/authenticate.js` or `verifyToken` directly.
- **Request flow:**
  1. Incoming HTTP request passes through middleware chain.
  2. `authenticate` middleware inspects `req.headers.cookie`.
  3. `extractTokenFromCookie` parses the header:
     - Absent token -> `401 UNAUTHENTICATED` (`Authentication required`).
     - Duplicate tokens -> `401 UNAUTHENTICATED` (`Invalid or expired token`).
  4. `verifyToken` validates token signature, algorithm (HS256 only), expiration, and non-empty `sub` claim:
     - Any failure -> `401 UNAUTHENTICATED` (`Invalid or expired token`).
  5. On success: sets `req.user = { id: session.userId }` and `req.tokenExp = session.exp`, then calls `next()`.
- **Modules and their responsibilities:**
  - `src/core/utils/password.js`: Hashing and verification via Argon2id with safe failure on malformed hashes.
  - `src/core/utils/jwt.js`: HS256 signing, verification, and shared cookie extraction.
  - `src/core/middleware/authenticate.js`: Express middleware protecting private routes.

## 4. Implementation decisions
| Decision | Reason | Alternatives considered | Consequence |
|---|---|---|---|
| Explicit `algorithms: ['HS256']` in `jwt.verify` | Prevents algorithm-confusion and `none`-algorithm bypass vulnerabilities. | Default verification without algorithm restriction. | Any token not signed strictly with HS256 is unconditionally rejected. |
| Reject duplicate `token` cookies | Prevents cookie-shadowing attacks where attacker crafts conflicting cookies. | Picking first or last cookie. | Guarantees deterministic, fail-safe authentication. |
| Safe false on malformed hash in `verifyPassword` | Avoids unhandled crashes if database contains corrupted hash data. | Throwing unhandled exceptions or masking all errors. | Format errors fail safely as false; genuine system/OS errors propagate. |
| Expose `exp` from `verifyToken` | Required for TASK-008 WebSocket gateway to schedule socket closure with code 4001 at token expiration. | Returning only userId. | Enables clean connection lifecycle coordination across transports. |

## 5. Debugging journal
- No blocking defects were encountered during TASK-004. Incorporating the 5 plan revisions upfront (locking to HS256, protecting claims, rejecting duplicate cookies, defining safe hash failure, and comprehensive negative testing) ensured all 35 cumulative smoke checks passed cleanly on the initial execution.

## 6. Phase 1 verification evidence
| Check | Command / Action | Expected Result | Actual Result | Status |
|---|---|---|---|---|
| Static Syntax Checks | `node --check` across `password.js`, `jwt.js`, `authenticate.js` | Valid ES module syntax | Passed without error | Passed |
| Cumulative Smoke Suite | `npm run smoke` (from root) | Runs `scripts/smoke.js` with all baseline + auth checks | All 35 assertion checks passed | Passed |
| Argon2id Hash Format | Generated password hash | Starts with `$argon2id$` | Verified `$argon2id$...` prefix | Passed |
| Password: Valid Match | `verifyPassword` with matching password | Returns `true` | Returned `true` | Passed |
| Password: Wrong Password | `verifyPassword` with incorrect password | Returns `false` | Returned `false` | Passed |
| Password: Malformed Hash | `verifyPassword` with `'not-a-valid-argon2-hash'` | Returns `false` safely | Returned `false` safely | Passed |
| JWT: Default Lifetime | Decoded `exp - iat` on default token | Exactly 86,400 seconds (24h) | Verified `exp - iat === 86400` | Passed |
| JWT: Wrong Secret | Verified token signed with different key | Throws 401 `UNAUTHENTICATED` | Threw 401 with uniform message | Passed |
| JWT: Unsupported Algorithm | Verified token signed with `none` | Throws 401 `UNAUTHENTICATED` | Threw 401 `UNAUTHENTICATED` | Passed |
| JWT: Missing Sub Claim | Verified token without `sub` claim | Throws 401 `UNAUTHENTICATED` | Threw 401 `UNAUTHENTICATED` | Passed |
| JWT: Expired Token | Verified token with `expiresIn: '-1s'` | Throws 401 `UNAUTHENTICATED` | Threw 401 `UNAUTHENTICATED` | Passed |
| JWT: Malformed Token | Verified `'malformed.token.string'` | Throws 401 `UNAUTHENTICATED` | Threw 401 `UNAUTHENTICATED` | Passed |
| Cookie Extraction: Single | `extractTokenFromCookie('token=xyz; other=1')` | Returns `'xyz'` | Returned `'xyz'` | Passed |
| Cookie Extraction: Missing | `extractTokenFromCookie('other=1')` | Returns `null` | Returned `null` | Passed |
| Cookie Extraction: Duplicate | `extractTokenFromCookie('token=a; token=b')` | Throws 401 `UNAUTHENTICATED` | Threw 401 `UNAUTHENTICATED` | Passed |
| HTTP Middleware: No Cookie | `GET /api/v1/test/auth-protected` without Cookie | Returns HTTP 401 `Authentication required` | Returned 401 `UNAUTHENTICATED` | Passed |
| HTTP Middleware: Invalid Cookie | `GET /api/v1/test/auth-protected` with invalid token | Returns HTTP 401 `Invalid or expired token` | Returned 401 `UNAUTHENTICATED` | Passed |
| HTTP Middleware: Duplicate Cookie | `GET /api/v1/test/auth-protected` with duplicate token | Returns HTTP 401 `Invalid or expired token` | Returned 401 `UNAUTHENTICATED` | Passed |
| HTTP Middleware: Valid Cookie | `GET /api/v1/test/auth-protected` with valid token | Returns HTTP 200 with `user.id` and `tokenExp` | Returned 200 OK with authenticated context | Passed |

## 7. Knowledge gaps, questions, and next targets
- **Knowledge gaps:** None.
- **Next learning targets:** TASK-005: Registration, Login and Signout (E.164 phone normalization with `libphonenumber-js`, password validation rules 12–128 chars, user repository queries, setting HTTP-only cookie, and applying rate limits).

## 8. Final reflection
TASK-004 delivered an uncompromising cryptographic foundation. Restricting tokens strictly to HS256, protecting against claim injection, enforcing duplicate-cookie rejection, and returning uniform error envelopes across all negative vectors ensures that subsequent feature tasks (auth flows, user directory, WebSocket handshake) build upon a verified, tamper-resistant authentication core.
