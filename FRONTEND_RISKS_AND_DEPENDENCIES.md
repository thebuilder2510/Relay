# Relay Frontend Risks, Dependencies & Discrepancies (V1)

This document details all verified architectural constraints, unsupported capabilities, spec-to-code discrepancies, and operational risks identified during the comprehensive read-only backend inspection.

Each item is classified into one of four categories:
- **Verified:** Directly confirmed in the active source code.
- **Potential Issue:** Practical operational or architectural friction that requires specific frontend handling.
- **Unsupported:** Functionality that does not exist in the backend and must not be assumed by the frontend.
- **Requires Clarification:** Architectural ambiguity that requires a product or design decision.

---

## 1. Missing Backend Capabilities & Unsupported Features

### 1.1 Direct Message Conversation Listing Endpoint
- **Classification:** **Supported** (Implemented in TASK-018)
- **Details:** The backend provides `GET /api/v1/conversations` to list active direct message conversations with keyset pagination. Each conversation item returns the conversation ID, `otherParticipant` (`id`, `name`), `lastMessage` (`id`, `senderId`, `content`, `createdAt`), `lastMessageAt`, and timestamps.
- **Impact on Frontend:**
  - The frontend can populate and synchronize the direct message conversation sidebar on cold start across devices by querying `GET /api/v1/conversations?limit=50`.
  - Client state updates when incoming `receive_message` frames arrive or messages are sent/retried over the WebSocket.
- **Source Reference:** [backend/src/modules/conversations/routes.js](file:///c:/Users/HP/Downloads/Message%20app/backend/src/modules/conversations/routes.js)

### 1.2 No Group Read Receipts or Delivery Status
- **Classification:** **Unsupported**
- **Details:** In the database schema, the `group_messages` table contains only:
  `id, group_id, sender_id, content, created_at` ([005_create_group_messages.sql](file:///c:/Users/HP/Downloads/Message%20app/backend/database/migrations/005_create_group_messages.sql)).
  There are no `delivered_at` or `read_at` columns, and no WebSocket events exist for marking group messages as read.
- **Impact on Frontend:**
  - Checkmarks for delivery/read receipts must be restricted **strictly to direct messages**.
  - Group messages must only display a "sent" status indicator in the UI.

### 1.3 No REST Endpoint for Sending Messages
- **Classification:** **Verified**
- **Details:** All message dispatching (direct and group) is implemented exclusively over the WebSocket gateway (`send_message`, `send_group_message`). There is no HTTP REST fallback (`POST /api/v1/messages`).
- **Impact on Frontend:**
  - If the WebSocket connection is degraded or fails to connect, users cannot send messages via HTTP. The frontend message input must be disabled or queued while the WebSocket is disconnected.

### 1.4 No Unread Message Count API
- **Classification:** **Unsupported**
- **Details:** There is no endpoint returning unread message counts per conversation.
- **Impact on Frontend:**
  - Unread badge counters must be calculated and tracked entirely within the client application state by comparing the latest received message timestamps against the last-viewed timestamp of each thread.

### 1.5 No User Avatars or Custom Profiles
- **Classification:** **Unsupported**
- **Details:** The `users` table contains only `id`, `name`, `number`, and `password_hash` ([001_create_users.sql](file:///c:/Users/HP/Downloads/Message%20app/backend/database/migrations/001_create_users.sql)). There are no avatar URLs, profile photos, bio texts, or user status messages.
- **Impact on Frontend:**
  - The frontend UI must generate deterministic avatar fallbacks (e.g., colored initials derived from the user's name) rather than expecting avatar image URLs.

---

## 2. Authentication, Cookies & CORS Dependencies

### 2.1 Cookie-Only Authentication (No Bearer Tokens)
- **Classification:** **Verified**
- **Details:** The backend authentication middleware ([authenticate.js](file:///c:/Users/HP/Downloads/Message%20app/backend/src/core/middleware/authenticate.js)) and the WebSocket upgrade handler ([gateway.js](file:///c:/Users/HP/Downloads/Message%20app/backend/src/ws/gateway.js#L230-L244)) extract the JWT exclusively from the `token` cookie in the `Cookie` header.
- **Impact on Frontend:**
  - All HTTP requests must specify `credentials: 'include'` (or `withCredentials: true`).
  - Tokens cannot be stored in `localStorage` or attached via `Authorization: Bearer <token>`.

### 2.2 Mandatory `Origin` Header on Mutating Requests
- **Classification:** **Verified**
- **Details:** The `validateOrigin` middleware ([csrf.js](file:///c:/Users/HP/Downloads/Message%20app/backend/src/core/middleware/csrf.js)) intercepts all `POST`, `PUT`, `PATCH`, and `DELETE` requests.
  - If the `Origin` header is absent: Returns HTTP 403 `FORBIDDEN` (`Origin header is required for state-changing requests`).
  - If the `Origin` does not match `CORS_ORIGIN` (default: `http://localhost:5173`): Returns HTTP 403 `FORBIDDEN` (`Untrusted request origin`).
- **Impact on Frontend:**
  - Modern browsers send `Origin` automatically on cross-origin requests and `fetch` mutations, but any custom mock client, test runner, or proxy that strips headers will trigger immediate 403 failures.

### 2.3 Cross-Origin Cookie Handling in Development
- **Classification:** **Potential Issue**
- **Details:** The backend sets the session cookie with `SameSite=Lax`. In local development, the frontend dev server typically runs on port 5173 (`http://localhost:5173`) while the backend runs on port 3000 (`http://localhost:3000`). While modern browsers consider same-scheme and same-registrable-domain as same-site, cross-port credentialed requests and cross-port WebSocket cookie transmission can exhibit subtle browser-specific restrictions.
- **Recommended Solution:**
  - Configure the frontend development server (e.g., Vite dev proxy) to reverse-proxy `/api` and `/ws` to `http://localhost:3000`.
  - This ensures all frontend communication occurs in a strictly **same-origin** context (`http://localhost:5173/api/...` and `ws://localhost:5173/ws`), completely bypassing cross-origin cookie quirks.

---

## 3. WebSocket Lifecycle & Reconnection Concerns

### 3.1 Strict Rejection of Tokens in WebSocket Query Parameters
- **Classification:** **Verified**
- **Details:** [gateway.js:225-228](file:///c:/Users/HP/Downloads/Message%20app/backend/src/ws/gateway.js#L225-L228) contains an explicit check:
  ```javascript
  if (url.searchParams.has('token')) {
    cleanupTimeout();
    return rejectUpgrade(socket, 401, 'Unauthorized');
  }
  ```
  Attempting to connect via `new WebSocket('ws://localhost:3000/ws?token=...')` will fail immediately.
- **Impact on Frontend:**
  - The WebSocket handshake must rely entirely on browser cookie transmission. The frontend must establish a session via `POST /api/v1/auth/signin` or `/signup` before opening the WebSocket.

### 3.2 24-Hour JWT Expiry Disconnect (Close Code 4001)
- **Classification:** **Verified**
- **Details:** The gateway sets a timer for the token's lifetime and forcibly closes the socket at expiration with custom code `4001` and reason `'AUTH_EXPIRED'` ([gateway.js:560-563](file:///c:/Users/HP/Downloads/Message%20app/backend/src/ws/gateway.js#L560-L563)).
- **Impact on Frontend:**
  - The WebSocket `onclose` handler must inspect event code `4001`.
  - When code `4001` is received, the client must **not** immediately loop-reconnect to `/ws`. It must prompt the user to re-authenticate or verify if the session can be recovered via `GET /api/v1/auth/me`.

### 3.3 Server Does Not Push Missed Inbound Messages on Reconnection
- **Classification:** **Verified**
- **Details:** When a user reconnects, the backend triggers `reconcilePendingDeliveries` ([gateway.js:506](file:///c:/Users/HP/Downloads/Message%20app/backend/src/ws/gateway.js#L506)). This updates `delivered_at = now()` in the database and notifies the *senders* that their messages were delivered. However, the server **does not replay** those undelivered messages to the reconnecting recipient over the WebSocket!
- **Impact on Frontend:**
  - Upon any WebSocket reconnection (e.g. recovering from sleep, network flap), the frontend **must actively re-fetch** recent messages for the active conversation using `GET /api/v1/messages?userId=<id>&limit=50`.
  - Re-fetched messages must be deduplicated by `id` before being merged into the state.

### 3.4 Handshake & Message Rate Limits
- **Classification:** **Verified**
- **Details:**
  - **Handshake Limit:** 10 handshakes per 60 seconds per user; 30 per 60 seconds per IP.
  - **Send Message Limit:** 30 messages per 60 seconds per user (shared between direct and group).
  - **Typing Indicator Limit:** 5 typing events per 1 second per user-target.
- **Impact on Frontend:**
  - Reconnection logic must use exponential backoff (e.g., 1s, 2s, 4s, up to 30s) to avoid burning the 10-attempt user quota.
  - Keypress events in the message composer must be throttled/debounced so `typing` frames are emitted at most once every 2 seconds.

---

## 4. Spec-to-Code Discrepancies

### 4.1 OpenAPI Swagger UI Path Duplication
- **Classification:** **Verified Discrepancy**
- **Details:** In [backend/src/app.js:93-100](file:///c:/Users/HP/Downloads/Message%20app/backend/src/app.js#L93-L100), the OpenAPI specification configures `servers: [{ url: '/api/v1' }]`. However, in the `paths` object:
  - Auth, users, and direct messages are declared without the prefix (e.g. `/auth/signup`, `/users`, `/messages`), which correctly resolve to `/api/v1/auth/signup`, `/api/v1/users`, etc.
  - Group routes are declared with the full path: `/api/v1/groups`, `/api/v1/groups/{groupId}` ([app.js:409](file:///c:/Users/HP/Downloads/Message%20app/backend/src/app.js#L409)). In Swagger UI (`/api/docs`), this resolves to `/api/v1/api/v1/groups`.
  - Health checks `/health/live` and `/health/ready` are declared under `paths`, but in Express they are mounted at the root (`/health/live`), not under `/api/v1`.
- **Actual Implementation Baseline:**
  - Express mounts routes at:
    - `app.use('/api/v1/auth', authRouter)`
    - `app.use('/api/v1/users', usersRouter)`
    - `app.use('/api/v1/messages', messagesRouter)`
    - `app.use('/api/v1/groups', groupsRouter)`
    - `app.get('/health/live', ...)`
    - `app.get('/health/ready', ...)`
  - The frontend must target the actual Express mount paths, not the Swagger path duplication.

### 4.2 Typographic & Event Naming in Early Documentation
- **Classification:** **Verified Discrepancy**
- **Details:** Early conceptual design notes mentioned possible camelCase WebSocket events (e.g. `sendMessage`, `readMessages`).
- **Actual Implementation Baseline:**
  - All WebSocket event names are strictly **snake_case**:
    - `send_message`, `send_group_message`, `receive_message`, `receive_group_message`
    - `typing`, `stop_typing`, `group_typing`, `group_stop_typing`
    - `read_messages`, `delivered_messages`
    - `online_users`, `online`, `offline`, `ack`, `error`
  - The envelope validator explicitly enforces snake_case: `/^[a-z]+(_[a-z]+)*$/`.

---

## 5. Summary of Architectural Dependencies

1. **Docker / Host Ports:**
   - Backend API & WebSocket: `http://localhost:3000` (Container internal: `3000`)
   - PostgreSQL: Host port `5433` (Container internal: `5432`)
   - Redis: Host port `6379` (Container internal: `6379`)
2. **Frontend Host Target:**
   - Default expected Origin: `http://localhost:5173`
3. **Environment Flags:**
   - `RATE_LIMIT_ENABLED: "true"`
   - `GROUP_MAX_MEMBERS: 100`
   - `WS_MAX_FRAME_BYTES: 65536`
   - `PRESENCE_HEARTBEAT_INTERVAL_MS: 25000`
   - `PRESENCE_TERMINATION_DEADLINE_MS: 60000`
