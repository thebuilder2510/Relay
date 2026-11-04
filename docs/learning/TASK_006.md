# TASK-006: User Read Endpoints Learning Record

## 1. Task outcome
- **Goal:** Implement the authenticated current-user profile endpoint (`GET /api/v1/auth/me`) and keyset-paginated user directory (`GET /api/v1/users`) preserving PostgreSQL microsecond timestamp precision and privacy boundaries.
- **Final status:** Passed verification
- **Related specifications:** `API_SPEC.md` (Sections 1, 3.4, 3.5, 7), `PROJECT_SPEC.md` (Sections 2.1, 14), `DATABASE.md` (Section 3.1), `TEST.md`.

## 2. Concepts learned

### Concept 1: Keyset Pagination vs Offset & PostgreSQL Microsecond Precision
- **Explanation in my own words:** Offset pagination (`OFFSET N LIMIT M`) degrades to $O(N)$ because the database engine must scan and discard $N$ rows, and suffers from page drift when items are inserted concurrently. Keyset pagination indexes directly into the sorted dataset using the tuple `(created_at, id) > ($cursorCreatedAt::timestamptz, $cursorId::uuid)`.
- **Where Relay uses it:** `backend/src/modules/users/repository.js`.
- **The Microsecond Invariant:** PostgreSQL `timestamptz` stores timestamps with microsecond resolution (6 fractional digits, e.g. `.123456Z`), whereas JavaScript `Date.toISOString()` truncates to milliseconds (3 fractional digits). Formatting the cursor timestamp in PostgreSQL via `to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')` guarantees that exact microsecond precision is preserved across base64url encoding and keyset comparisons.
- **Why this approach was chosen:** Guarantees deterministic, stable $O(1)$ page traversal backed by the composite index `idx_users_created_id (created_at, id)`.

### Concept 2: Opaque Base64URL Cursors & Safe Failure
- **Explanation in my own words:** Cursors should be treated as opaque tokens by clients. Relay packs `{ createdAt, id }` into a base64url-encoded string. When received, the server decodes and validates that `createdAt` matches ISO 8601 UTC with up to 6 fractional digits and `id` is a valid UUID v4 string.
- **Where Relay uses it:** `backend/src/core/utils/pagination.js` (`encodeCursor`, `decodeCursor`).
- **Why this approach was chosen:** Malformed or tampered cursors are rejected safely with `400 VALIDATION_ERROR` before reaching PostgreSQL, preventing unhandled 500 database parse errors.

### Concept 3: Name-Prefix Filtering with Wildcard Escaping
- **Explanation in my own words:** The user directory supports optional prefix search on name (`ILIKE $prefix || '%'`). In SQL `LIKE`/`ILIKE`, `%` and `_` are active wildcards. An unescaped search string could match unintended substrings.
- **Where Relay uses it:** `backend/src/modules/users/repository.js`.
- **Why this approach was chosen:** Escaping `[%_\\]` ensures literal prefix matching and applies search filtering prior to the keyset predicate in the `WHERE` clause.

### Concept 4: Privacy Boundaries: Current User (`/auth/me`) vs Directory (`/users`)
- **Explanation in my own words:** Phone numbers in Relay serve as authentication identifiers. In the user directory (`GET /api/v1/users`), exposing phone numbers would compromise user privacy and enable platform-wide phone scraping.
- **Where Relay uses it:** `backend/src/modules/users/dtos.js` (`formatUserDirectoryItem`) and `backend/src/modules/auth/dtos.js` (`formatUserDto`).
- **Why this approach was chosen:** `GET /api/v1/auth/me` returns `{ id, name, number }` to the authenticated account owner, while `GET /api/v1/users` strictly exposes only public profile attributes `{ id, name }`, excluding caller and account identifiers.

## 3. Architecture and execution flow
- **Entry points:**
  - `GET /api/v1/auth/me`: Authenticated current user profile.
  - `GET /api/v1/users`: Keyset-paginated directory.
- **Execution Flow (Current User):**
  1. `authenticate` middleware verifies JWT cookie, sets `req.user.id`.
  2. `authController.me` calls `authService.me(req.user.id)`.
  3. `authRepository.findById` queries PostgreSQL.
  4. If user not found (e.g. deleted account), throws `404 NOT_FOUND`.
  5. Returns HTTP 200 with `{ user: { id, name, number } }`.
- **Execution Flow (User Directory):**
  1. `authenticate` verifies cookie.
  2. `validateQuery(listUsersSchema)` validates and coerces `limit` (1–100, default 50), optional `cursor`, optional `search`.
  3. `usersService.list` decodes `cursor` if present.
  4. `usersRepository.listUsers` executes parameterized SQL:
     - `WHERE id != $currentUserId`
     - Optional: `AND name ILIKE $searchPrefix`
     - Optional: `AND (created_at, id) > ($cursorCreatedAt::timestamptz, $cursorId::uuid)`
     - `ORDER BY created_at ASC, id ASC LIMIT $limit + 1`
  5. If `rows.length > limit`, sets `hasNextPage = true`, slices extra row, and encodes last row's `cursor_created_at` and `id` into `nextCursor`. Otherwise `nextCursor = null`.
  6. Maps rows through `formatUserDirectoryItem` (`{ id, name }`).
  7. Returns HTTP 200 with `{ users, page: { limit, nextCursor } }`.

## 4. Implementation decisions
| Decision | Reason | Alternatives considered | Consequence |
|---|---|---|---|
| PostgreSQL `to_char` for cursor timestamps | Preserves 6-digit microsecond precision without JS Date millisecond truncation. | JavaScript `Date.toISOString()` or Unix millisecond epoch. | Eliminates pagination jitter, duplicate items, or skipped records around microsecond boundaries. |
| User directory DTO `{ id, name }` | Protects user privacy against phone number scraping per `API_SPEC.md` and `PROJECT_SPEC.md`. | Returning phone number in directory. | Phone numbers remain private to account owners; directory only exposes public names. |
| `limit + 1` query fetch | Determines existence of next page without running an expensive `COUNT(*)` query. | Separate `SELECT COUNT(*)` query or client-side trial-and-error. | High-performance, single-query keyset pagination. |
| Wildcard escaping for prefix search | Prevents `%` and `_` from acting as wildcards in prefix searches. | Raw string interpolation or unescaped parameter. | Safe, literal prefix matching without query distortion. |

## 5. Debugging journal
- **Symptom 1:** Re-running signup inside the smoke runner for user directory test fixtures hit `HTTP 429 RATE_LIMITED`.
  - *Evidence:* Section 8 of the smoke runner had already consumed the 5-request/900s signup IP rate-limit bucket from `127.0.0.1`.
  - *Fix:* Inserted isolated test user fixtures for directory checks directly via `pool.query`, cleanly separating the directory read verification from the signup rate-limiter verification.

## 6. Phase 1 verification evidence
| Check | Command / Action | Expected Result | Actual Result | Status |
|---|---|---|---|---|
| Static Syntax Checks | `node --check` across users module and pagination files | Zero syntax errors | All files passed cleanly | Passed |
| Cumulative Smoke Suite | `npm run smoke` (from root) | Ephemeral server runs 132 assertion checks | All 132 assertions passed | Passed |
| Current User: Unauthenticated | `GET /api/v1/auth/me` without cookie | Returns HTTP 401 `UNAUTHENTICATED` | Returned 401 `UNAUTHENTICATED` | Passed |
| Current User: Authenticated | `GET /api/v1/auth/me` with valid token | Returns HTTP 200 `{ user: { id, name, number } }` | Returned 200 with full user account DTO | Passed |
| Current User: Deleted Account | `GET /api/v1/auth/me` for non-existent UUID | Returns HTTP 404 `NOT_FOUND` | Returned 404 `NOT_FOUND` | Passed |
| Directory: Unauthenticated | `GET /api/v1/users` without cookie | Returns HTTP 401 `UNAUTHENTICATED` | Returned 401 `UNAUTHENTICATED` | Passed |
| Directory: Caller Exclusion | `GET /api/v1/users` as authenticated caller | Caller ID is omitted from returned directory | Caller ID verified absent | Passed |
| Directory: Field Whitelist | Inspect all directory user items | Strictly `{ id, name }`; zero phone numbers or hashes | Verified `number` is undefined across all items | Passed |
| Directory: Limit Minimum | `GET /api/v1/users?limit=0` | Returns HTTP 400 `VALIDATION_ERROR` | Returned 400 `VALIDATION_ERROR` | Passed |
| Directory: Limit Maximum | `GET /api/v1/users?limit=101` | Returns HTTP 400 `VALIDATION_ERROR` | Returned 400 `VALIDATION_ERROR` | Passed |
| Directory: Malformed Cursor | `GET /api/v1/users?cursor=invalid!` | Returns HTTP 400 `VALIDATION_ERROR` | Returned 400 `VALIDATION_ERROR` | Passed |
| Directory: Keyset Traversal | Traversal across multiple pages with `limit=2` | Page 1 returns 2 users + `nextCursor`; Page 2 returns remaining users with disjoint IDs | Verified disjoint multi-page traversal | Passed |
| Directory: Prefix Search | `GET /api/v1/users?search=Alpha` | Returns matching name prefix, excludes non-matches | Verified prefix match and exclusion | Passed |
| Directory: Search Case-Insensitive | `GET /api/v1/users?search=alpha` | Matches "Alpha Directory User" | Verified case-insensitive matching | Passed |

## 7. Knowledge gaps, questions, and next targets
- **Knowledge gaps:** None.
- **Next learning targets:** TASK-007: Direct Message History (`GET /api/v1/messages?userId=<uuid>&limit=50&before=<cursor>`).

## 8. Final reflection
TASK-006 implemented robust, privacy-respecting user read endpoints. The current user profile (`/auth/me`) correctly loads and serializes the authenticated account owner's full details, while the user directory (`/users`) protects user privacy by exposing only public profile fields (`id`, `name`) and excluding the caller. Preserving PostgreSQL microsecond precision directly via `to_char` ensures that keyset pagination remains stable and deterministic without millisecond truncation anomalies.
