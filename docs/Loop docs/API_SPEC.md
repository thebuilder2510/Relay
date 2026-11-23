# Relay V1 HTTP API Specification

## 1. Conventions

- Base path: `/api/v1`
- Content type: `application/json`
- Authentication: JWT in an HTTP-only `token` cookie.
- IDs: UUID strings.
- Timestamps: ISO 8601 UTC.
- Validation: Zod.
- Error envelope:
```json
{
  "error": {
    "code": "VALIDATION_ERROR",
    "message": "Request validation failed",
    "details": {}
  }
}
```

### 1.1 Status codes

- `200`: successful read/update/action
- `201`: resource created
- `204`: successful operation with no response body
- `400`: malformed or invalid input
- `401`: missing/invalid authentication
- `403`: authenticated but not authorized
- `404`: resource or membership does not exist
- `409`: state conflict, duplicate identifier collision, or invariant violation
- `429`: rate limit exceeded
- `500`: unexpected server error
- `503`: required dependency unavailable

Never expose stack traces, SQL errors, password state, or internal secrets in responses.

## 2. Authentication and cookie security

Cookie attributes:
- `HttpOnly: true`
- `Secure: true` in production
- `SameSite=Lax` by default
- `Path=/`
- Explicit expiration/max-age

If the deployment requires `SameSite=None`, `Secure` is mandatory and Origin/CSRF validation is mandatory on every state-changing cookie-authenticated endpoint.

CORS must use an explicit allowlist and `credentials: true`; wildcard origins are prohibited with credentialed cookies. CORS is not CSRF protection.

For state-changing requests:
- Validate the `Origin` header against configured trusted frontend origins.
- Reject absent or untrusted Origin where browser-cookie authentication is used, unless a documented non-browser client flow is explicitly supported.
- Optionally require a CSRF token in addition to Origin validation if the deployment threat model requires it.

## 3. Endpoints

### 3.1 Sign up

`POST /api/v1/auth/signup`

Authentication: none.

Request:
```json
{
  "name": "Alice",
  "number": "+14155552671",
  "password": "long-password"
}
```

Rules:
- Trim and validate name.
- Require international E.164 format with a leading `+`; no country allowlist. Validate using a maintained phone-number parsing library and reject invalid or impossible numbers. Store the normalized E.164 value.
- Enforce a 12-128 character password length. Allow spaces and Unicode; no mandatory composition rules. Never trim or otherwise modify the password.
- Hash with Argon2id.
- Database unique constraint is final defense against concurrent duplicate numbers.

Success `201`:
```json
{
  "user": {
    "id": "uuid",
    "name": "Alice",
    "number": "+14155552671"
  }
}
```
Sets `token` cookie.

Errors: `400`, `409` (number already registered), `429`.

### 3.2 Sign in

`POST /api/v1/auth/signin`

Authentication: none.

Request:
```json
{
  "number": "+14155552671",
  "password": "long-password"
}
```

Normalize E.164 number exactly as signup does. Compare with Argon2id hash. Do not trim the password. Use a generic invalid-credentials response to avoid account enumeration.

Success `200`:
```json
{
  "user": {
    "id": "uuid",
    "name": "Alice",
    "number": "+14155552671"
  }
}
```
Sets `token` cookie.

Errors: `400`, `401`, `429`.

### 3.3 Sign out

`POST /api/v1/auth/signout`

Authentication: optional. Clears the cookie. Does not revoke an already-issued JWT or terminate already-open sockets in V1. Apply the general authenticated HTTP mutation limits when the request has a valid authenticated session; no separate signout counter exists. The operation is idempotent.

Success `204`.

### 3.4 Current user

`GET /api/v1/auth/me`

Authentication: required.

Success `200`:
```json
{
  "user": {
    "id": "uuid",
    "name": "Alice",
    "number": "+14155552671"
  }
}
```

Errors: `401`, `404`.

### 3.5 List users

`GET /api/v1/users?limit=50&cursor=<opaque-cursor>&search=<optional-query>`

Authentication: required.

Success `200`:
```json
{
  "users": [
    {"id": "uuid", "name": "Bob"}
  ],
  "page": {"limit": 50, "nextCursor": "base64url-cursor-or-null"}
}
```

Rules:
- Exclude the authenticated user.
- Search is optional and matches a case-insensitive name prefix only; do not search by phone number or any other account identifier.
- Return only public profile fields: `id` and `name`. Do not return phone numbers, password hashes, or other account identifiers.
- Cursor pagination is mandatory: default `limit=50`, maximum `limit=100`; stable `(created_at, id)` ordering; apply the name-prefix filter before pagination; return `nextCursor` when another page exists, otherwise `null`. Never return an unbounded directory.

Errors: `401`, `429`, `500`.

### 3.6 Direct message history

`GET /api/v1/messages?userId=<uuid>`

Authentication: required.

Success `200`:
```json
{
  "messages": [
    {
      "id": "uuid",
      "senderId": "uuid",
      "receiverId": "uuid",
      "content": "Hello",
      "createdAt": "2026-11-02T06:30:00.000Z",
      "deliveredAt": null,
      "readAt": null
    }
  ],
  "page": {"limit": 50, "hasMore": true, "nextBefore": "base64url-cursor"}
}
```

Rules:
- Return both directions between authenticated user and `userId`.
- Caller must be one of the two participants.
- Query newest rows before the cursor, then return the page in ascending chronological order.
- `limit` defaults to `50`, minimum `1`, maximum `100`.
- `before` is an opaque base64url cursor encoding the exact SQL-produced UTC timestamp string (six fractional digits) and `id`; do not derive it from JavaScript `Date`.
- Response includes `hasMore` and `nextBefore`.
- Do not allow a client to request another conversation without being one of its participants.

Errors: `400`, `401`, `404`, `429`.

### 3.7 Create group

`POST /api/v1/groups`

Authentication: required.

Request:
```json
{
  "name": "Project Team",
  "memberIds": ["uuid", "uuid"]
}
```

Rules:
- Creator is inserted as `ADMIN`.
- Validate all member IDs.
- Deduplicate member IDs.
- Group and initial memberships are created in one transaction.

Success `201`:
```json
{
  "group": {
    "id": "uuid",
    "name": "Project Team",
    "createdAt": "2026-11-02T06:30:00.000Z"
  }
}
```

Errors: `400`, `401`, `404` for unknown users, `429`.

### 3.8 List groups

`GET /api/v1/groups`

Authentication: required.

Returns groups where the authenticated user is a member.

Success `200`:
```json
{"groups": [{"id": "uuid", "name": "Project Team", "role": "ADMIN"}]}
```

Errors: `401`.

### 3.9 Get group details

`GET /api/v1/groups/:groupId`

Authentication: required and must be a member.

Success `200`:
```json
{
  "group": {
    "id": "uuid",
    "name": "Project Team",
    "members": [
      {"userId": "uuid", "name": "Alice", "role": "ADMIN"}
    ]
  }
}
```

Errors: `401`, `404` when the group does not exist or the caller is not a member (membership is concealed as resource absence). An authenticated non-admin attempting an admin-only operation receives `403`.

### 3.10 Group message history

`GET /api/v1/groups/:groupId/messages`

Authentication: required and must be a member.

Rules:
- `limit` defaults to `50`, minimum `1`, maximum `100`.
- `before` is an opaque base64url cursor encoding the exact SQL-produced UTC timestamp string (six fractional digits) and `id`; do not derive it from JavaScript `Date`.
- Fetch `limit + 1` rows descending before the cursor, trim the extra row, then return the page ascending.
- Response includes `page: { limit, hasMore, nextBefore }`.

Success `200`:
```json
{
  "messages": [
    {
      "id": "uuid",
      "groupId": "uuid",
      "senderId": "uuid",
      "content": "Hello team",
      "createdAt": "2026-11-02T06:30:00.000Z"
    }
  ],
  "page": {"limit": 50, "hasMore": true, "nextBefore": "base64url-cursor"}
}
```

Errors: `401`, `404` when the group does not exist or the caller is not a member. An authenticated member lacking admin permission for a mutation receives `403`.

### 3.11 Add group member

`POST /api/v1/groups/:groupId/members`

Authentication: required; caller must be an admin.

Request:
```json
{"userId": "uuid"}
```

Rules:
- Only admins can add members.
- A newly added member defaults to `MEMBER`; promoting to `ADMIN` must be an explicit authorized action.
- Duplicate membership returns `409 CONFLICT`.

Success `201`.

Errors: `400`, `401`, `403`, `404`, `409`.

### 3.12 Remove group member

`DELETE /api/v1/groups/:groupId/members/:userId`

Authentication: required; an admin may remove another member, and any member may remove themselves.

No JSON body.

Rules:
- Admin may remove another member; any member may remove themselves.
- A non-admin cannot remove another member.
- Missing target membership returns `404`.
- Caller without permission returns `403`.
- If the operation would cause the last admin to leave or be removed, return `409 CONFLICT`.
- The current last admin must promote another current member through a separate, committed role-change request before leaving or being removed. Do not combine promotion and leave/removal in one request or transaction.
- The last admin may explicitly delete the group through the group-deletion endpoint.
- Enforce authorization and the invariant transactionally with a group row lock.

Success `204`.

### 3.13 Change member role

`PATCH /api/v1/groups/:groupId/members/:userId`

Authentication: required; caller must be an admin.

Request:
```json
{"role": "ADMIN"}
```

Rules:
- Only `ADMIN` and `MEMBER` are valid.
- Demoting the last admin returns `409 CONFLICT`; promote another member in a separate, committed request first.
- New members are always created with role `MEMBER`; role promotion is performed only through this endpoint.
- Use a transaction and group row lock.

Success `200`.

Errors: `400`, `401`, `403`, `404`, `409`.

### 3.14 Delete group

`DELETE /api/v1/groups/:groupId`

Authentication: required; caller must be an admin. This is an explicit group deletion operation, not a side effect of leaving.

Success `204`.

Errors: `401`, `403`, `404`.

### 3.15 Health

`GET /health/live`

Unauthenticated liveness check. Returns process status only.

`GET /health/ready`

Unauthenticated readiness check. Verifies required PostgreSQL and Redis dependencies with bounded timeouts.

Do not expose credentials, connection strings, or detailed infrastructure errors in public health responses.

### 3.16 List direct conversations

`GET /api/v1/conversations`

Authentication: required.

Parameters:
- `limit` (integer, optional): Number of conversations to return (1–100, default 50).
- `cursor` (string, optional): Opaque base64url keyset cursor for the next page.

Success `200`:
```json
{
  "conversations": [
    {
      "id": "e0b8a34b-4cb5-46aa-bd6a-f76159654d01",
      "otherParticipant": {
        "id": "18f0376d-8b06-4074-b5a7-96a15dbf1a4e",
        "name": "Bob Jones"
      },
      "lastMessage": {
        "id": "d1a6c420-7f2a-43cf-a75d-3571d79e6cf2",
        "senderId": "18f0376d-8b06-4074-b5a7-96a15dbf1a4e",
        "content": "Sounds good, see you tomorrow!",
        "createdAt": "2026-11-20T10:15:30.123456Z"
      },
      "lastMessageAt": "2026-11-20T10:15:30.123456Z",
      "createdAt": "2026-11-18T09:00:00.000000Z",
      "updatedAt": "2026-11-20T10:15:30.123456Z"
    }
  ],
  "page": {
    "limit": 50,
    "nextCursor": "base64url-cursor"
  }
}
```

Rules:
- Returns only conversations where the authenticated user is a participant (`user1_id` or `user2_id`).
- Results are ordered by `last_message_at DESC, id DESC`.
- The `otherParticipant` object dynamically resolves to the conversation partner.
- `cursor` encodes the exact SQL-produced UTC timestamp text (`to_char(c.last_message_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`) and the conversation UUID.
- Keyset pagination limitation: Provides deterministic ordering for an unchanged dataset. When new messages arrive during active pagination, updated conversations move to the top of the ordering key (`last_message_at`).

Errors: `400`, `401`, `429`, `500`.

## 4. Rate limiting

Use Redis-backed shared counters. Each dimension is independent; exceeding either dimension returns `429 RATE_LIMITED`. Redis unavailability fails closed with `503 DEPENDENCY_UNAVAILABLE`.

- Signup: 5 requests per IP and independently 5 per normalized E.164 identifier per 900 seconds.
- Signin: 10 attempts per IP and independently 10 per normalized E.164 identifier per 900 seconds. Return generic invalid-credentials responses; do not reveal account existence.
- Authenticated state-changing HTTP methods (`POST`, `PUT`, `PATCH`, `DELETE`), excluding signup/signin: 60 per authenticated user and independently 120 per IP per 60 seconds. This includes signout. Read-only endpoints are excluded from this general mutation limit. Endpoint-specific limits remain independently applicable.
- WebSocket handshake attempts: charge 30/IP per 60 seconds before JWT verification, including failed authentication attempts. Never use an unverified JWT subject as a rate-limit key. After successful JWT signature and claims verification, charge 10/verified-user per 60 seconds.
- Simultaneous WebSocket connections are separately capped at 5 per user and 20 per IP.
- Message sends: 30 per user per 60 seconds.
- Typing: 5 per user/target or group per second.

Use Redis-backed shared limits when requests may reach multiple backend instances. Return `429` with a retry hint. Do not permanently lock accounts based only on attacker-controlled IP/identifier traffic.

## 5. Validation and error mapping

- Validate route params, query, and body independently.
- Normalize phone number before repository lookup.
- Map known unique/FK/check violations to stable application errors.
- Do not leak raw PostgreSQL constraint names.
- Use `404` for missing resources/membership, `403` for denied operations, and `409` for state conflicts such as last-admin violation or conflicting idempotency key.
- Log internal cause with request ID; return safe error envelope.

## 6. Module contract

Each feature module uses:
- `routes.js`
- `controller.js`
- `service.js`
- `repository.js`
- `validator.js`
- `dtos.js`

Routes must not call repositories directly. Services own transactions and business rules. Repositories own SQL.


## 7. Canonical errors and pagination details

All HTTP errors use:
```json
{
  "error": {
    "code": "VALIDATION_ERROR",
    "message": "Request validation failed",
    "details": {}
  }
}
```

Canonical codes: `VALIDATION_ERROR` (400), `UNAUTHENTICATED` (401), `FORBIDDEN` (403), `NOT_FOUND` (404), `CONFLICT` (409), `IDEMPOTENCY_CONFLICT` (409), `RATE_LIMITED` (429), `DEPENDENCY_UNAVAILABLE` (503), and `INTERNAL_ERROR` (500). Do not expose SQL errors or stack traces.

For history endpoints:
- `GET /api/v1/messages?userId=<uuid>&limit=50`
- `GET /api/v1/messages?userId=<uuid>&limit=50&before=<opaque-cursor>`
- `GET /api/v1/groups/:groupId/messages?limit=50`
- `GET /api/v1/groups/:groupId/messages?limit=50&before=<opaque-cursor>`

`before` represents the `(created_at, id)` of the oldest item on the preceding page. The API returns chronological order within each page. Clients prepend older pages to the conversation.

## 8. Group leave and deletion

The same member-removal endpoint handles leaving:
`DELETE /api/v1/groups/:groupId/members/:userId`

- If `userId` equals the authenticated caller, this is self-leave.
- If `userId` differs, caller must be an admin.
- The last admin cannot self-leave; return `409 CONFLICT`. They must promote another member through a separate, committed request first, or explicitly delete the group.
- Group deletion is explicit and admin-only. Delete the group in a PostgreSQL transaction; the configured `ON DELETE CASCADE` foreign keys remove its memberships and group messages. After commit, invalidate the entire group membership-cache entry locally and publish `membership.invalidated` with `{ groupId }` so every instance evicts it.

## 9. Cookie deployment profile

Preferred deployment is same-site frontend and API origins (for example, `app.example.com` and `api.example.com`): set `SameSite=Lax`, `Secure=true` in production, `HttpOnly=true`, and configure exact CORS origins with credentials.

If frontend and API are cross-site (for example, unrelated hosting domains), use `SameSite=None; Secure` and enforce strict Origin validation on all state-changing cookie-authenticated routes and the WebSocket upgrade. CORS alone is not CSRF protection.


## 10. Integration test Origin requirement

Tests for state-changing cookie-authenticated endpoints must send an allowed `Origin` header. Do not disable Origin/CSRF middleware in the test environment.

Example:
```js
await request(app)
  .post("/api/v1/auth/signin")
  .set("Origin", "http://localhost:5173")
  .send(credentials);
```

Use an explicitly configured test origin in the test environment. Test both an allowed origin and a rejected origin.


## 11. Cursor precision

The `before` cursor preserves PostgreSQL microsecond precision. The server builds its timestamp component from the SQL alias `cursor_created_at`, produced with:
```sql
to_char(created_at AT TIME ZONE 'UTC',
        'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
```
It must not use `created_at.toISOString()` or another JavaScript `Date` conversion to build the cursor. The exact timestamp string is encoded in base64url and passed back unchanged for a `::timestamptz` cast in the history query.

## 12. `read_messages` ACK contract

The server ACKs a successful `read_messages` command with:
```json
{
  "event": "read_messages",
  "status": "ok",
  "messageIds": ["id-actually-updated-by-the-database"]
}
```
`messageIds` contains only IDs returned by the database update. The request accepts at most `READ_IDS_MAX=100` unique IDs; larger lists are rejected with `VALIDATION_ERROR`.

## 13. Authentication lifetime

V1 access JWT lifetime is `24h`. There is no refresh-token endpoint in V1. After expiry, HTTP requests require sign-in and WebSocket connections are closed at token expiry with code `4001` and reason `AUTH_EXPIRED`. The client should treat this as an authentication-expired signal, clear stale local auth state, and route the user through sign-in.


## 14. Finalized identity, pagination, proxy, and security contract

### Phone numbers

Accept international E.164 numbers only, with a leading `+` and valid country code. No country allowlist applies. Validate with a maintained phone-number parsing library, reject invalid/impossible values, normalize before lookup/insert, and store canonical E.164. Do not use regex alone for phone-number validity.

### Passwords

Minimum 12 characters, maximum 128 characters. Spaces and Unicode are allowed. No mandatory uppercase/lowercase/digit/symbol composition. Never trim passwords before hashing or verification. Hash with Argon2id.

### User directory cursor

`GET /api/v1/users?limit=50&cursor=<opaque-cursor>&search=<optional-name-prefix>` uses keyset pagination ordered by `(created_at, id)`, default 50 and maximum 100. Search is case-insensitive name-prefix matching only; phone-number search is not supported. Apply the name filter before the cursor predicate. Exclude the authenticated user. Return only `id` and `name`, never phone numbers or account identifiers. Return `nextCursor` when more results exist, otherwise `null`. The cursor encodes the exact SQL-produced UTC timestamp text and UUID; do not build it from a JavaScript `Date`.

### Proxy trust

`TRUST_PROXY=false` by default. In production configure only the actual trusted proxy addresses/hops. Never blindly trust `X-Forwarded-For`. Rate-limit IP identity must use the client IP resolved under the explicit proxy configuration.

### Origin and CSRF

State-changing cookie-authenticated HTTP requests must validate an allowed Origin. Tests must send an explicitly configured allowed Origin and include rejected-Origin cases. Never disable Origin/CSRF checks globally to make tests pass.
