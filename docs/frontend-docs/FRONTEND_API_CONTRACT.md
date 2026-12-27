# Relay Frontend REST API Contract (V1)

This specification defines the complete, verified REST API contract implemented by the Relay backend. All endpoints, parameters, payload schemas, headers, status codes, and error formats are derived directly from the active backend source code (`backend/src/`).

---

## 1. Global API Conventions

### 1.1 Base URL & Content Type
- **Base Path:** `/api/v1` (with operational health routes mounted at `/health`)
- **Transport:** HTTP/1.1 (JSON)
- **Content-Type:** `application/json` (Required for all requests with a request body; max payload size: 64 KB, configured via `express.json({ limit: '64kb' })` in [backend/src/app.js](file:///c:/Users/HP/Downloads/Message%20app/backend/src/app.js#L36))

### 1.2 Authentication & Session Management
- **Mechanism:** HTTP-only signed JWT cookie named `token`.
- **Bearer Token Support:** **None.** Neither the REST middleware ([authenticate.js](file:///c:/Users/HP/Downloads/Message%20app/backend/src/core/middleware/authenticate.js)) nor the WebSocket gateway accept `Authorization: Bearer <token>` headers or query strings.
- **Cookie Security Attributes:**
  - `HttpOnly: true` (JavaScript cannot read `document.cookie`)
  - `Path: /`
  - `SameSite: lax`
  - `Secure: true` in production (`NODE_ENV === 'production'`); `false` in development.
  - `Max-Age: 86400000` (24 hours in milliseconds, matching `JWT_EXPIRES_IN=24h`).
- **Frontend Fetch/XHR Requirement:** All frontend requests must specify `credentials: 'include'` (or `withCredentials: true` in Axios/XMLHttpRequest) to ensure the browser transmits the `token` cookie across origins.

### 1.3 State-Changing Origin / CSRF Protection
- **Middleware:** `validateOrigin` ([backend/src/core/middleware/csrf.js](file:///c:/Users/HP/Downloads/Message%20app/backend/src/core/middleware/csrf.js))
- **Applicability:** Strictly enforced on all mutating HTTP methods (`POST`, `PUT`, `PATCH`, `DELETE`). Safe read methods (`GET`, `HEAD`, `OPTIONS`) skip this check.
- **Rules:**
  1. The `Origin` request header is **mandatory** on all mutating requests. If omitted, the request is rejected immediately with HTTP 403 `FORBIDDEN` (`Origin header is required for state-changing requests`).
  2. The `Origin` header value must exactly match an entry in the backend's configured allowlist `CORS_ORIGIN` (default: `http://localhost:5173`). Untrusted origins are rejected with HTTP 403 `FORBIDDEN` (`Untrusted request origin`).

### 1.4 Rate Limiting & Headers
Rate limits are enforced atomically in Redis via Lua scripts ([backend/src/core/middleware/rateLimiter.js](file:///c:/Users/HP/Downloads/Message%20app/backend/src/core/middleware/rateLimiter.js)). When rate limits are evaluated, the following response headers are returned:
- `X-RateLimit-Limit`: Maximum requests permitted in the sliding window.
- `X-RateLimit-Remaining`: Remaining request quota.
- `Retry-After`: Seconds to wait before retrying (present on HTTP 429).

If Redis is unreachable or times out (2000 ms), the backend **fails closed** with HTTP 503 `DEPENDENCY_UNAVAILABLE`.

### 1.5 Standard Error Envelope
All error responses adhere strictly to the following JSON structure ([backend/src/core/middleware/errorHandler.js](file:///c:/Users/HP/Downloads/Message%20app/backend/src/core/middleware/errorHandler.js)):
```json
{
  "error": {
    "code": "ERROR_CODE_STRING",
    "message": "Human readable error description",
    "details": {}
  }
}
```

Canonical Error Codes ([backend/src/core/errors/errorCodes.js](file:///c:/Users/HP/Downloads/Message%20app/backend/src/core/errors/errorCodes.js)):
- `VALIDATION_ERROR` (HTTP 400)
- `UNAUTHENTICATED` (HTTP 401)
- `FORBIDDEN` (HTTP 403)
- `NOT_FOUND` (HTTP 404)
- `CONFLICT` (HTTP 409)
- `IDEMPOTENCY_CONFLICT` (HTTP 409)
- `RATE_LIMITED` (HTTP 429)
- `INTERNAL_ERROR` (HTTP 500)
- `DEPENDENCY_UNAVAILABLE` (HTTP 503)

---

## 2. Operational Health Endpoints

### 2.1 Process Liveness Check
- **Method:** `GET`
- **Path:** `/health/live`
- **Authentication:** None
- **Source Reference:** [backend/src/app.js:55-57](file:///c:/Users/HP/Downloads/Message%20app/backend/src/app.js#L55-L57)
- **Success Response (200 OK):**
  ```json
  {
    "status": "ok"
  }
  ```

### 2.2 Dependency Readiness Check
- **Method:** `GET`
- **Path:** `/health/ready`
- **Authentication:** None
- **Source Reference:** [backend/src/app.js:60-87](file:///c:/Users/HP/Downloads/Message%20app/backend/src/app.js#L60-L87)
- **Behavior:** Pings PostgreSQL (`SELECT 1`) and Redis (`PING`) with a bounded 2000 ms timeout.
- **Success Response (200 OK):**
  ```json
  {
    "status": "ready"
  }
  ```
- **Error Response (503 Service Unavailable):**
  ```json
  {
    "error": {
      "code": "DEPENDENCY_UNAVAILABLE",
      "message": "Required dependency unavailable",
      "details": {}
    }
  }
  ```

---

## 3. Authentication Endpoints

Mounted via `authRouter` at `/api/v1/auth` ([backend/src/modules/auth/routes.js](file:///c:/Users/HP/Downloads/Message%20app/backend/src/modules/auth/routes.js)).

### 3.1 User Registration (Sign Up)
- **Method:** `POST`
- **Path:** `/api/v1/auth/signup`
- **Authentication:** None
- **Required Headers:**
  - `Content-Type: application/json`
  - `Origin: <trusted_origin>`
- **Rate Limits:**
  - IP Dimension: 5 requests per IP per 900 seconds (`signup:ip`).
  - Identifier Dimension: 5 requests per HMAC-SHA256(normalized number) per 900 seconds (`signup:identifier`).
- **Validation Constraints:**
  - `name`: Non-empty string, trimmed, 1 to 100 characters.
  - `number`: Valid international E.164 phone number starting with `+` (validated via `libphonenumber-js`).
  - `password`: String containing 12 to 128 Unicode code points (`[...val].length`). Raw input is preserved without trimming.
- **Request Body Example:**
  ```json
  {
    "name": "Alice Smith",
    "number": "+14155552671",
    "password": "correct-horse-battery-staple-123"
  }
  ```
- **Success Response (201 Created):**
  - **Header:** `Set-Cookie: token=<jwt>; Path=/; Max-Age=86400; HttpOnly; SameSite=Lax`
  - **Body:**
    ```json
    {
      "user": {
        "id": "a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11",
        "name": "Alice Smith",
        "number": "+14155552671"
      }
    }
    ```
- **Error Responses:**
  - `400 VALIDATION_ERROR`: Malformed phone number or password length outside [12, 128].
  - `403 FORBIDDEN`: Missing or untrusted `Origin` header.
  - `409 CONFLICT`: Phone number is already registered (`users_number_key` violation).
  - `429 RATE_LIMITED`: Signup attempt limit exceeded for IP or phone number.
  - `503 DEPENDENCY_UNAVAILABLE`: Redis rate limiter unavailable.
- **Source References:**
  - Route: [backend/src/modules/auth/routes.js:114-121](file:///c:/Users/HP/Downloads/Message%20app/backend/src/modules/auth/routes.js#L114-L121)
  - Controller: [backend/src/modules/auth/controller.js:21-32](file:///c:/Users/HP/Downloads/Message%20app/backend/src/modules/auth/controller.js#L21-L32)
  - Service: [backend/src/modules/auth/service.js:28-52](file:///c:/Users/HP/Downloads/Message%20app/backend/src/modules/auth/service.js#L28-L52)
  - Schema: [backend/src/modules/auth/validator.js:65-73](file:///c:/Users/HP/Downloads/Message%20app/backend/src/modules/auth/validator.js#L65-L73)

### 3.2 User Authentication (Sign In)
- **Method:** `POST`
- **Path:** `/api/v1/auth/signin`
- **Authentication:** None
- **Required Headers:**
  - `Content-Type: application/json`
  - `Origin: <trusted_origin>`
- **Rate Limits:**
  - IP Dimension: 10 requests per IP per 900 seconds (`signin:ip`).
  - Identifier Dimension: 10 requests per HMAC-SHA256(normalized number) per 900 seconds (`signin:identifier`).
- **Validation Constraints:**
  - `number`: Valid international E.164 string starting with `+`.
  - `password`: String between 12 and 128 Unicode code points.
- **Request Body Example:**
  ```json
  {
    "number": "+14155552671",
    "password": "correct-horse-battery-staple-123"
  }
  ```
- **Success Response (200 OK):**
  - **Header:** `Set-Cookie: token=<jwt>; Path=/; Max-Age=86400; HttpOnly; SameSite=Lax`
  - **Body:**
    ```json
    {
      "user": {
        "id": "a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11",
        "name": "Alice Smith",
        "number": "+14155552671"
      }
    }
    ```
- **Error Responses:**
  - `400 VALIDATION_ERROR`: Malformed input.
  - `401 UNAUTHENTICATED`: Generic `"Invalid phone number or password"`. (Executes dummy Argon2 verification if user does not exist to mitigate timing side-channels).
  - `403 FORBIDDEN`: Missing or untrusted `Origin` header.
  - `429 RATE_LIMITED`: Signin attempt limit exceeded.
- **Source References:**
  - Route: [backend/src/modules/auth/routes.js:124-131](file:///c:/Users/HP/Downloads/Message%20app/backend/src/modules/auth/routes.js#L124-L131)
  - Service: [backend/src/modules/auth/service.js:62-86](file:///c:/Users/HP/Downloads/Message%20app/backend/src/modules/auth/service.js#L62-L86)

### 3.3 User Sign Out
- **Method:** `POST`
- **Path:** `/api/v1/auth/signout`
- **Authentication:** Optional. If valid cookie present, charges authenticated mutation limits; if unauthenticated/expired, request is unmetered. Idempotent.
- **Required Headers:**
  - `Origin: <trusted_origin>`
- **Request Body:** None
- **Success Response (204 No Content):**
  - **Header:** `Set-Cookie: token=; Path=/; Expires=Thu, 01 Jan 1970 00:00:00 GMT; HttpOnly; SameSite=Lax`
  - **Body:** Empty
- **Error Responses:**
  - `403 FORBIDDEN`: Missing or untrusted `Origin` header.
  - `429 RATE_LIMITED`: Authenticated mutation rate limit exceeded (if authenticated).
- **Source References:**
  - Route: [backend/src/modules/auth/routes.js:134-140](file:///c:/Users/HP/Downloads/Message%20app/backend/src/modules/auth/routes.js#L134-L140)
  - Controller: [backend/src/modules/auth/controller.js:54-57](file:///c:/Users/HP/Downloads/Message%20app/backend/src/modules/auth/controller.js#L54-L57)

### 3.4 Current User Profile (Session Recovery)
- **Method:** `GET`
- **Path:** `/api/v1/auth/me`
- **Authentication:** Required (Valid `token` cookie).
- **Request Body:** None
- **Success Response (200 OK):**
  ```json
  {
    "user": {
      "id": "a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11",
      "name": "Alice Smith",
      "number": "+14155552671"
    }
  }
  ```
- **Error Responses:**
  - `401 UNAUTHENTICATED`: Missing, expired, malformed, or tampered token cookie.
  - `404 NOT_FOUND`: Authenticated user ID no longer exists in database.
- **Source References:**
  - Route: [backend/src/modules/auth/routes.js:143-147](file:///c:/Users/HP/Downloads/Message%20app/backend/src/modules/auth/routes.js#L143-L147)
  - Service: [backend/src/modules/auth/service.js:95-105](file:///c:/Users/HP/Downloads/Message%20app/backend/src/modules/auth/service.js#L95-L105)

---

## 4. User Directory Endpoints

Mounted via `usersRouter` at `/api/v1/users` ([backend/src/modules/users/routes.js](file:///c:/Users/HP/Downloads/Message%20app/backend/src/modules/users/routes.js)).

### 4.1 List / Search Users
- **Method:** `GET`
- **Path:** `/api/v1/users`
- **Authentication:** Required (Valid `token` cookie).
- **Query Parameters:**
  - `limit` (integer, optional): Number of users to return. Range: `1` to `100`. Default: `50`.
  - `cursor` (string, optional): Opaque base64url keyset cursor from a previous page's `nextCursor`.
  - `search` (string, optional): Case-insensitive prefix search string matched against `name` (`name ILIKE '<search>%'`). Max length: `100`.
- **Directory Invariants:**
  - The calling user is **strictly excluded** from results (`id != $1`).
  - Returned items contain **strictly public fields** (`id`, `name`). Phone numbers (`number`), password hashes, and timestamps are withheld.
  - Pagination ordering: Chronological ascending by creation timestamp and ID (`created_at ASC, id ASC`).
- **Success Response (200 OK):**
  ```json
  {
    "users": [
      {
        "id": "b1fecc99-9c0b-4ef8-bb6d-6bb9bd380b22",
        "name": "Bob Jones"
      },
      {
        "id": "c2ffdd88-9c0b-4ef8-bb6d-6bb9bd380c33",
        "name": "Carol Danvers"
      }
    ],
    "page": {
      "limit": 50,
      "nextCursor": "eyJjcmVhdGVkQXQiOiIyMDI2LTExLTE4VDEwOjAwOjAwLjAwMDAwMFoiLCJpZCI6ImMyZmZkZDg4LTljMGItNGVmOC1iYjZkLTZiYjliZDM4MGMzMyJ9"
    }
  }
  ```
  *(Note: `nextCursor` is `null` when no additional records remain).*
- **Error Responses:**
  - `400 VALIDATION_ERROR`: Invalid limit outside [1, 100] or malformed cursor.
  - `401 UNAUTHENTICATED`: Missing or invalid authentication cookie.
- **Source References:**
  - Route: [backend/src/modules/users/routes.js:11-16](file:///c:/Users/HP/Downloads/Message%20app/backend/src/modules/users/routes.js#L11-L16)
  - Repository: [backend/src/modules/users/repository.js:14-50](file:///c:/Users/HP/Downloads/Message%20app/backend/src/modules/users/repository.js#L14-L50)
  - DTO: [backend/src/modules/users/dtos.js:11-17](file:///c:/Users/HP/Downloads/Message%20app/backend/src/modules/users/dtos.js#L11-L17)

---

## 5. Direct Message History Endpoints

Mounted via `messagesRouter` at `/api/v1/messages` ([backend/src/modules/messages/routes.js](file:///c:/Users/HP/Downloads/Message%20app/backend/src/modules/messages/routes.js)).

### 5.1 Get Direct Message History
- **Method:** `GET`
- **Path:** `/api/v1/messages`
- **Authentication:** Required (Valid `token` cookie).
- **Query Parameters:**
  - `userId` (string, UUID, **required**): Target conversation participant's UUID.
  - `limit` (integer, optional): Number of messages to return. Range: `1` to `100`. Default: `50`.
  - `before` (string, optional): Opaque base64url keyset cursor representing the upper time bound for backward pagination.
- **Behavior & Constraints:**
  - Self-chat history queries (`userId === currentUserId`) are forbidden and return HTTP 400 `VALIDATION_ERROR`.
  - Target participant existence is verified against the `users` table; returns HTTP 404 `NOT_FOUND` if the target does not exist.
  - Fetches rows backward (`created_at DESC, id DESC`), but returns messages in **ascending chronological order** (oldest first within the returned page).
- **Success Response (200 OK):**
  ```json
  {
    "messages": [
      {
        "id": "e4a5d3f2-1111-4000-8000-000000000001",
        "senderId": "b1fecc99-9c0b-4ef8-bb6d-6bb9bd380b22",
        "receiverId": "a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11",
        "content": "Hello Alice!",
        "createdAt": "2026-11-18T10:15:30.123456Z",
        "deliveredAt": "2026-11-18T10:15:30.456789Z",
        "readAt": "2026-11-18T10:16:00.000000Z"
      },
      {
        "id": "e4a5d3f2-1111-4000-8000-000000000002",
        "senderId": "a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11",
        "receiverId": "b1fecc99-9c0b-4ef8-bb6d-6bb9bd380b22",
        "content": "Hi Bob, how are you?",
        "createdAt": "2026-11-18T10:16:15.654321Z",
        "deliveredAt": "2026-11-18T10:16:15.987654Z",
        "readAt": null
      }
    ],
    "page": {
      "limit": 50,
      "hasMore": true,
      "nextBefore": "eyJjcmVhdGVkQXQiOiIyMDI2LTExLTE4VDEwOjE1OjMwLjEyMzQ1NloiLCJpZCI6ImU0YTVkM2YyLTExMTEtNDAwMC04MDAwLTAwMDAwMDAwMDAwMSJ9"
    }
  }
  ```
  *(Note: `deliveredAt` and `readAt` are nullable ISO-8601 UTC strings. `nextBefore` is `null` when `hasMore` is `false`).*
- **Error Responses:**
  - `400 VALIDATION_ERROR`: Missing/invalid `userId`, self-chat query, limit outside [1, 100], or malformed `before` cursor.
  - `401 UNAUTHENTICATED`: Missing or invalid authentication cookie.
  - `404 NOT_FOUND`: Target user does not exist.
- **Source References:**
  - Route: [backend/src/modules/messages/routes.js:11-16](file:///c:/Users/HP/Downloads/Message%20app/backend/src/modules/messages/routes.js#L11-L16)
  - Service: [backend/src/modules/messages/service.js:22-76](file:///c:/Users/HP/Downloads/Message%20app/backend/src/modules/messages/service.js#L22-L76)
  - Repository: [backend/src/modules/messages/repository.js:31-67](file:///c:/Users/HP/Downloads/Message%20app/backend/src/modules/messages/repository.js#L31-L67)

### 5.2 List Direct Conversations
- **Method:** `GET`
- **Path:** `/api/v1/conversations`
- **Authentication:** Required (Valid `token` cookie).
- **Query Parameters:**
  - `limit` (integer, optional): Number of conversations to return. Range: `1` to `100`. Default: `50`.
  - `cursor` (string, optional): Opaque base64url keyset cursor for forward pagination.
- **Behavior & Constraints:**
  - Returns only direct conversations where the authenticated caller is a participant (`user1_id` or `user2_id`).
  - Conversations are ordered by latest activity: `last_message_at DESC, id DESC`.
  - `otherParticipant` dynamically exposes the target contact's public details (`id`, `name`).
  - `lastMessage` provides the latest message preview (`id`, `senderId`, `content`, `createdAt`).
  - Keyset pagination limitation: Keyset cursor provides deterministic traversal over static datasets; when active conversations receive new messages, they move to the top of the list.
- **Success Response (200 OK):**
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
      "nextCursor": "eyJjcmVhdGVkQXQiOiIyMDI2LTExLTIwVDEwOjE1OjMwLjEyMzQ1NloiLCJpZCI6ImUwYjhhMzRiLTRjYjUtNDZhYS1iZDZhLWY3NjE1OTY1NGQwMSJ9"
    }
  }
  ```
- **Error Responses:**
  - `400 VALIDATION_ERROR`: Limit outside [1, 100] or malformed `cursor`.
  - `401 UNAUTHENTICATED`: Missing or invalid authentication cookie.
- **Source References:**
  - Route: [backend/src/modules/conversations/routes.js](file:///c:/Users/HP/Downloads/Message%20app/backend/src/modules/conversations/routes.js)
  - Service: [backend/src/modules/conversations/service.js](file:///c:/Users/HP/Downloads/Message%20app/backend/src/modules/conversations/service.js)
  - Repository: [backend/src/modules/conversations/repository.js](file:///c:/Users/HP/Downloads/Message%20app/backend/src/modules/conversations/repository.js)
  - Frontend Client: [frontend/src/api/conversations.js](file:///c:/Users/HP/Downloads/Message%20app/frontend/src/api/conversations.js)
  - Frontend Context: [frontend/src/context/DirectChatContext.jsx](file:///c:/Users/HP/Downloads/Message%20app/frontend/src/context/DirectChatContext.jsx)

---

## 6. Group Management & Group History Endpoints

Mounted via `groupsRouter` at `/api/v1/groups` ([backend/src/modules/groups/routes.js](file:///c:/Users/HP/Downloads/Message%20app/backend/src/modules/groups/routes.js)). All routes require authentication (`groupsRouter.use(authenticate)`).

### 6.1 Create Group
- **Method:** `POST`
- **Path:** `/api/v1/groups`
- **Authentication:** Required
- **Required Headers:**
  - `Content-Type: application/json`
  - `Origin: <trusted_origin>`
- **Rate Limits:** General authenticated mutation limits (60/min per user, 120/min per IP).
- **Validation Constraints:**
  - `name`: Non-empty string, trimmed, 1 to 100 characters.
  - `memberIds` (array of UUIDs, optional, default `[]`): List of initial member UUIDs. Creator is automatically deduplicated and assigned the `ADMIN` role; invited members are assigned `MEMBER`.
  - Total members (`1 + uniqueMemberIds.length`) cannot exceed `GROUP_MAX_MEMBERS` (100).
- **Request Body Example:**
  ```json
  {
    "name": "Project Apollo",
    "memberIds": [
      "b1fecc99-9c0b-4ef8-bb6d-6bb9bd380b22",
      "c2ffdd88-9c0b-4ef8-bb6d-6bb9bd380c33"
    ]
  }
  ```
- **Success Response (201 Created):**
  ```json
  {
    "group": {
      "id": "f5b6e4d3-2222-4000-8000-000000000001",
      "name": "Project Apollo",
      "createdAt": "2026-11-18T10:30:00.000Z"
    }
  }
  ```
- **Error Responses:**
  - `400 VALIDATION_ERROR`: Empty name, invalid UUIDs, or member count > 100.
  - `403 FORBIDDEN`: Missing or untrusted `Origin` header.
  - `404 NOT_FOUND`: One or more referenced users in `memberIds` do not exist.
  - `429 RATE_LIMITED`: Mutation rate limit exceeded.
- **Source References:**
  - Route: [backend/src/modules/groups/routes.js:23-29](file:///c:/Users/HP/Downloads/Message%20app/backend/src/modules/groups/routes.js#L23-L29)
  - Service: [backend/src/modules/groups/service.js:39-104](file:///c:/Users/HP/Downloads/Message%20app/backend/src/modules/groups/service.js#L39-L104)

### 6.2 List User's Groups
- **Method:** `GET`
- **Path:** `/api/v1/groups`
- **Authentication:** Required
- **Request Body:** None
- **Success Response (200 OK):**
  ```json
  {
    "groups": [
      {
        "id": "f5b6e4d3-2222-4000-8000-000000000001",
        "name": "Project Apollo",
        "role": "ADMIN"
      },
      {
        "id": "f5b6e4d3-3333-4000-8000-000000000002",
        "name": "General Discussion",
        "role": "MEMBER"
      }
    ]
  }
  ```
- **Source References:**
  - Route: [backend/src/modules/groups/routes.js:32-35](file:///c:/Users/HP/Downloads/Message%20app/backend/src/modules/groups/routes.js#L32-L35)
  - Service: [backend/src/modules/groups/service.js:112-115](file:///c:/Users/HP/Downloads/Message%20app/backend/src/modules/groups/service.js#L112-L115)

### 6.3 Get Group Details & Member Roster
- **Method:** `GET`
- **Path:** `/api/v1/groups/:groupId`
- **Authentication:** Required
- **URL Parameters:**
  - `groupId` (UUID): Group ID.
- **Concealed Authorization:** If the group does not exist or the caller is not an active member, returns HTTP 404 `NOT_FOUND` to conceal group existence from non-members.
- **Success Response (200 OK):**
  ```json
  {
    "group": {
      "id": "f5b6e4d3-2222-4000-8000-000000000001",
      "name": "Project Apollo",
      "members": [
        {
          "userId": "a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11",
          "name": "Alice Smith",
          "role": "ADMIN"
        },
        {
          "userId": "b1fecc99-9c0b-4ef8-bb6d-6bb9bd380b22",
          "name": "Bob Jones",
          "role": "MEMBER"
        }
      ]
    }
  }
  ```
- **Error Responses:**
  - `400 VALIDATION_ERROR`: Malformed `groupId`.
  - `404 NOT_FOUND`: Group does not exist or caller is not a member.
- **Source References:**
  - Route: [backend/src/modules/groups/routes.js:38-42](file:///c:/Users/HP/Downloads/Message%20app/backend/src/modules/groups/routes.js#L38-L42)
  - Service: [backend/src/modules/groups/service.js:126-144](file:///c:/Users/HP/Downloads/Message%20app/backend/src/modules/groups/service.js#L126-L144)

### 6.4 Add Group Member
- **Method:** `POST`
- **Path:** `/api/v1/groups/:groupId/members`
- **Authentication:** Required
- **Required Headers:**
  - `Content-Type: application/json`
  - `Origin: <trusted_origin>`
- **Authorization:** Caller must have `ADMIN` role in the group.
- **Request Body Example:**
  ```json
  {
    "userId": "d3eecc77-9c0b-4ef8-bb6d-6bb9bd380d44"
  }
  ```
- **Success Response (201 Created):**
  ```json
  {
    "success": true
  }
  ```
- **Error Responses:**
  - `400 VALIDATION_ERROR`: Group has reached capacity (`GROUP_MAX_MEMBERS=100`).
  - `403 FORBIDDEN`: Caller is not an `ADMIN` or missing/untrusted `Origin`.
  - `404 NOT_FOUND`: Target user does not exist or caller not a member.
  - `409 CONFLICT`: Target user is already an active member of this group.
- **Post-Mutation Effect:** Invalidates local membership cache and publishes `membership.invalidated` cluster-wide over Redis Pub/Sub.
- **Source References:**
  - Route: [backend/src/modules/groups/routes.js:53-60](file:///c:/Users/HP/Downloads/Message%20app/backend/src/modules/groups/routes.js#L53-L60)
  - Service: [backend/src/modules/groups/service.js:156-239](file:///c:/Users/HP/Downloads/Message%20app/backend/src/modules/groups/service.js#L156-L239)

### 6.5 Remove Member / Self-Leave
- **Method:** `DELETE`
- **Path:** `/api/v1/groups/:groupId/members/:userId`
- **Authentication:** Required
- **Required Headers:**
  - `Origin: <trusted_origin>`
- **Authorization:** Caller must be an `ADMIN`, or `callerId === targetUserId` (self-leave).
- **Invariant:** Cannot remove or leave as the last `ADMIN`. Another member must be promoted first.
- **Success Response (204 No Content):** Empty body.
- **Error Responses:**
  - `403 FORBIDDEN`: Non-admin attempting to remove another member.
  - `404 NOT_FOUND`: Group not found or target user is not a member.
  - `409 CONFLICT`: Invariant violation (`"Cannot remove the last admin. Promote another member first."`).
- **Post-Mutation Effect:** Invalidates local cache and publishes `membership.invalidated`.
- **Source References:**
  - Route: [backend/src/modules/groups/routes.js:63-69](file:///c:/Users/HP/Downloads/Message%20app/backend/src/modules/groups/routes.js#L63-L69)
  - Service: [backend/src/modules/groups/service.js:251-321](file:///c:/Users/HP/Downloads/Message%20app/backend/src/modules/groups/service.js#L251-L321)

### 6.6 Update Member Role
- **Method:** `PATCH`
- **Path:** `/api/v1/groups/:groupId/members/:userId`
- **Authentication:** Required
- **Required Headers:**
  - `Content-Type: application/json`
  - `Origin: <trusted_origin>`
- **Authorization:** Caller must be an `ADMIN`.
- **Invariant:** Cannot demote the last remaining `ADMIN` to `MEMBER`.
- **Request Body Example:**
  ```json
  {
    "role": "ADMIN"
  }
  ```
- **Success Response (200 OK):**
  ```json
  {
    "member": {
      "userId": "b1fecc99-9c0b-4ef8-bb6d-6bb9bd380b22",
      "role": "ADMIN"
    }
  }
  ```
- **Error Responses:**
  - `400 VALIDATION_ERROR`: Invalid role value (must be `'ADMIN'` or `'MEMBER'`).
  - `403 FORBIDDEN`: Caller not an admin.
  - `404 NOT_FOUND`: Group or target member not found.
  - `409 CONFLICT`: Cannot demote the last admin.
- **Source References:**
  - Route: [backend/src/modules/groups/routes.js:72-79](file:///c:/Users/HP/Downloads/Message%20app/backend/src/modules/groups/routes.js#L72-L79)
  - Service: [backend/src/modules/groups/service.js:334-411](file:///c:/Users/HP/Downloads/Message%20app/backend/src/modules/groups/service.js#L334-L411)

### 6.7 Delete Group
- **Method:** `DELETE`
- **Path:** `/api/v1/groups/:groupId`
- **Authentication:** Required
- **Required Headers:**
  - `Origin: <trusted_origin>`
- **Authorization:** Caller must be an `ADMIN`.
- **Behavior:** Cascades deletion to `group_members` and `group_messages`.
- **Success Response (204 No Content):** Empty body.
- **Error Responses:**
  - `403 FORBIDDEN`: Caller is not an admin.
  - `404 NOT_FOUND`: Group not found or caller not a member.
- **Source References:**
  - Route: [backend/src/modules/groups/routes.js:82-88](file:///c:/Users/HP/Downloads/Message%20app/backend/src/modules/groups/routes.js#L82-L88)
  - Service: [backend/src/modules/groups/service.js:422-468](file:///c:/Users/HP/Downloads/Message%20app/backend/src/modules/groups/service.js#L422-L468)

### 6.8 Get Group Message History
- **Method:** `GET`
- **Path:** `/api/v1/groups/:groupId/messages`
- **Authentication:** Required
- **Query Parameters:**
  - `limit` (integer, optional): Number of messages. Range: `1` to `100`. Default: `50`.
  - `before` (string, optional): Base64url keyset cursor for backward pagination.
- **Concealed Authorization:** Returns HTTP 404 `NOT_FOUND` if the group does not exist or caller is not a member.
- **Behavior:** Queries reverse chronological order (`created_at DESC, id DESC`), returns in **chronological ascending order** within the page. Group messages **do not have read or delivery receipts**.
- **Success Response (200 OK):**
  ```json
  {
    "messages": [
      {
        "id": "d1a2b3c4-5555-4000-8000-000000000001",
        "groupId": "f5b6e4d3-2222-4000-8000-000000000001",
        "senderId": "a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11",
        "content": "Welcome to Apollo team chat!",
        "createdAt": "2026-11-18T10:35:00.000000Z"
      }
    ],
    "page": {
      "limit": 50,
      "hasMore": false,
      "nextBefore": null
    }
  }
  ```
- **Error Responses:**
  - `400 VALIDATION_ERROR`: Limit outside [1, 100] or malformed cursor.
  - `404 NOT_FOUND`: Group not found or caller not a member.
- **Source References:**
  - Route: [backend/src/modules/groups/routes.js:45-50](file:///c:/Users/HP/Downloads/Message%20app/backend/src/modules/groups/routes.js#L45-L50)
  - Service: [backend/src/modules/groups/service.js:581-620](file:///c:/Users/HP/Downloads/Message%20app/backend/src/modules/groups/service.js#L581-L620)
  - DTO: [backend/src/modules/groups/dtos.js:100-109](file:///c:/Users/HP/Downloads/Message%20app/backend/src/modules/groups/dtos.js#L100-L109)
