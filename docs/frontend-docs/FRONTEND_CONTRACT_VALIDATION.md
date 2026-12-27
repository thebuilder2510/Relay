# Relay Frontend Integration Contract: Second-Pass Validation Report

This report presents the second-pass validation of the four Relay Frontend V1 integration documents:
- `FRONTEND_API_CONTRACT.md`
- `FRONTEND_WEBSOCKET_CONTRACT.md`
- `FRONTEND_INTEGRATION_MAP.md`
- `FRONTEND_RISKS_AND_DEPENDENCIES.md`

All findings are derived from a read-only audit against the active backend implementation in `backend/src/` and database migrations in `backend/database/migrations/`.

---

## 1. REST API Contract Verification

### 1.1 Endpoint & Routing Verification
Every REST endpoint defined in [FRONTEND_API_CONTRACT.md](file:///c:/Users/HP/Downloads/Message%20app/FRONTEND_API_CONTRACT.md) was checked against the Express application mounting in [backend/src/app.js](file:///c:/Users/HP/Downloads/Message%20app/backend/src/app.js#L768-L803) and individual router definitions:

| Endpoint | Documented Method & Path | Actual Express Router Mount | Verified Code Location |
| :--- | :--- | :--- | :--- |
| **Liveness** | `GET /health/live` | `app.get('/health/live')` | [app.js:55-57](file:///c:/Users/HP/Downloads/Message%20app/backend/src/app.js#L55-L57) |
| **Readiness** | `GET /health/ready` | `app.get('/health/ready')` | [app.js:60-87](file:///c:/Users/HP/Downloads/Message%20app/backend/src/app.js#L60-L87) |
| **Sign Up** | `POST /api/v1/auth/signup` | `authRouter.post('/signup')` | [routes.js:114-121](file:///c:/Users/HP/Downloads/Message%20app/backend/src/modules/auth/routes.js#L114-L121) |
| **Sign In** | `POST /api/v1/auth/signin` | `authRouter.post('/signin')` | [routes.js:124-131](file:///c:/Users/HP/Downloads/Message%20app/backend/src/modules/auth/routes.js#L124-L131) |
| **Sign Out** | `POST /api/v1/auth/signout` | `authRouter.post('/signout')` | [routes.js:134-140](file:///c:/Users/HP/Downloads/Message%20app/backend/src/modules/auth/routes.js#L134-L140) |
| **Current User**| `GET /api/v1/auth/me` | `authRouter.get('/me')` | [routes.js:143-147](file:///c:/Users/HP/Downloads/Message%20app/backend/src/modules/auth/routes.js#L143-L147) |
| **List Users** | `GET /api/v1/users` | `usersRouter.get('/')` | [routes.js:11-16](file:///c:/Users/HP/Downloads/Message%20app/backend/src/modules/users/routes.js#L11-L16) |
| **Direct History**| `GET /api/v1/messages` | `messagesRouter.get('/')` | [routes.js:11-16](file:///c:/Users/HP/Downloads/Message%20app/backend/src/modules/messages/routes.js#L11-L16) |
| **Create Group** | `POST /api/v1/groups` | `groupsRouter.post('/')` | [routes.js:23-29](file:///c:/Users/HP/Downloads/Message%20app/backend/src/modules/groups/routes.js#L23-L29) |
| **List Groups** | `GET /api/v1/groups` | `groupsRouter.get('/')` | [routes.js:32-35](file:///c:/Users/HP/Downloads/Message%20app/backend/src/modules/groups/routes.js#L32-L35) |
| **Group Details**| `GET /api/v1/groups/:groupId`| `groupsRouter.get('/:groupId')` | [routes.js:38-42](file:///c:/Users/HP/Downloads/Message%20app/backend/src/modules/groups/routes.js#L38-L42) |
| **Add Member** | `POST /api/v1/groups/:groupId/members` | `groupsRouter.post('/:groupId/members')` | [routes.js:53-60](file:///c:/Users/HP/Downloads/Message%20app/backend/src/modules/groups/routes.js#L53-L60) |
| **Remove/Leave** | `DELETE /api/v1/groups/:groupId/members/:userId` | `groupsRouter.delete('/:groupId/members/:userId')` | [routes.js:63-69](file:///c:/Users/HP/Downloads/Message%20app/backend/src/modules/groups/routes.js#L63-L69) |
| **Update Role** | `PATCH /api/v1/groups/:groupId/members/:userId` | `groupsRouter.patch('/:groupId/members/:userId')` | [routes.js:72-79](file:///c:/Users/HP/Downloads/Message%20app/backend/src/modules/groups/routes.js#L72-L79) |
| **Delete Group** | `DELETE /api/v1/groups/:groupId` | `groupsRouter.delete('/:groupId')` | [routes.js:82-88](file:///c:/Users/HP/Downloads/Message%20app/backend/src/modules/groups/routes.js#L82-L88) |
| **Group History**| `GET /api/v1/groups/:groupId/messages` | `groupsRouter.get('/:groupId/messages')` | [routes.js:45-50](file:///c:/Users/HP/Downloads/Message%20app/backend/src/modules/groups/routes.js#L45-L50) |

### 1.2 Schema & Validation Details
- **Phone Validation:** Confirmed in [backend/src/modules/auth/validator.js:8-35](file:///c:/Users/HP/Downloads/Message%20app/backend/src/modules/auth/validator.js#L8-L35). Rejects any phone number that does not start with `+`. Transforms input using `parsePhoneNumberWithError(val).format('E.164')`.
- **Password Length Validation:** Confirmed in [backend/src/modules/auth/validator.js:41-60](file:///c:/Users/HP/Downloads/Message%20app/backend/src/modules/auth/validator.js#L41-L60). Password length is verified via `[...val].length`, enforcing 12 to 128 Unicode code points. Preserves raw whitespace and characters verbatim without trimming.
- **Directory Keyset Pagination vs Message Pagination:**
  - `GET /api/v1/users`: [backend/src/modules/users/service.js:41-47](file:///c:/Users/HP/Downloads/Message%20app/backend/src/modules/users/service.js#L41-L47) returns `{ users: [...], page: { limit, nextCursor } }`. There is **no `hasMore` field** on directory pagination. The cursor is `null` when no further page exists.
  - `GET /api/v1/messages` & `GET /api/v1/groups/:groupId/messages`: [backend/src/modules/messages/service.js:68-75](file:///c:/Users/HP/Downloads/Message%20app/backend/src/modules/messages/service.js#L68-L75) and [backend/src/modules/groups/dtos.js:100-109](file:///c:/Users/HP/Downloads/Message%20app/backend/src/modules/groups/dtos.js#L100-L109) return `{ messages: [...], page: { limit, hasMore, nextBefore } }`. Both message history endpoints include the boolean `hasMore`.
- **Pagination Cursor Construction:**
  - Implemented in [backend/src/core/utils/pagination.js](file:///c:/Users/HP/Downloads/Message%20app/backend/src/core/utils/pagination.js). Cursors are opaque base64url strings containing JSON `{ createdAt: string, id: string }`.
  - Microsecond precision: The SQL queries explicitly format timestamps using `to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')` to prevent loss of precision across pagination boundaries.
- **Error Format:**
  - Confirmed in [backend/src/core/middleware/errorHandler.js:55-61](file:///c:/Users/HP/Downloads/Message%20app/backend/src/core/middleware/errorHandler.js#L55-L61). Every error response is `{ error: { code, message, details } }`. When a Zod validation error occurs, `details` is populated by `err.flatten()`.

---

## 2. WebSocket Protocol & Event Verification

### 2.1 Inbound Client Events
Verified against [backend/src/ws/gateway.js](file:///c:/Users/HP/Downloads/Message%20app/backend/src/ws/gateway.js#L601-L1214) and [backend/src/ws/validator.js](file:///c:/Users/HP/Downloads/Message%20app/backend/src/ws/validator.js):

| Event `type` | Inbound Payload Schema | ACK Behavior | Source Reference |
| :--- | :--- | :--- | :--- |
| `send_message` | `{ id: UUID, to: UUID, content: string (1–4000 chars) }` | Returns `{ type: 'ack', requestId, payload: { event: 'send_message', status: 'accepted', messageId } }` | [gateway.js:603-705](file:///c:/Users/HP/Downloads/Message%20app/backend/src/ws/gateway.js#L603-L705) |
| `send_group_message` | `{ id: UUID, groupId: UUID, content: string (1–4000 chars) }` | Returns `{ type: 'ack', requestId, payload: { event: 'send_group_message', status: 'accepted', messageId } }` | [gateway.js:765-867](file:///c:/Users/HP/Downloads/Message%20app/backend/src/ws/gateway.js#L765-L867) |
| `read_messages` | `{ to: UUID, messageIds: UUID[] (1–100) }` | Returns `{ type: 'ack', requestId, payload: { event: 'read_messages', status: 'ok', messageIds: updatedIds } }` | [gateway.js:1099-1164](file:///c:/Users/HP/Downloads/Message%20app/backend/src/ws/gateway.js#L1099-L1164) |
| `typing` | `{ to: UUID }` | **No ACK (fire-and-forget).** Errors return `{ type: 'error' }`. | [gateway.js:897-981](file:///c:/Users/HP/Downloads/Message%20app/backend/src/ws/gateway.js#L897-L981) |
| `stop_typing` | `{ to: UUID }` | **No ACK (fire-and-forget).** | [gateway.js:897-981](file:///c:/Users/HP/Downloads/Message%20app/backend/src/ws/gateway.js#L897-L981) |
| `group_typing` | `{ groupId: UUID }` | **No ACK (fire-and-forget).** | [gateway.js:985-1096](file:///c:/Users/HP/Downloads/Message%20app/backend/src/ws/gateway.js#L985-L1096) |
| `group_stop_typing`| `{ groupId: UUID }` | **No ACK (fire-and-forget).** | [gateway.js:985-1096](file:///c:/Users/HP/Downloads/Message%20app/backend/src/ws/gateway.js#L985-L1096) |

### 2.2 Outbound Server Events
Verified against [backend/src/ws/pubsub.js](file:///c:/Users/HP/Downloads/Message%20app/backend/src/ws/pubsub.js#L82-L267) and [backend/src/ws/validator.js](file:///c:/Users/HP/Downloads/Message%20app/backend/src/ws/validator.js):

| Event `type` | Outbound Payload Schema | Target Recipient(s) | Persistence |
| :--- | :--- | :--- | :--- |
| `receive_message` | `{ id, from, name, content, createdAt }` | Addressed recipient | **Persisted** in PostgreSQL `messages` |
| `receive_group_message` | `{ id, groupId, groupName, from, name, content, createdAt }` | All group members (excluding sender) | **Persisted** in PostgreSQL `group_messages` |
| `delivered_messages` | `{ messageIds: UUID[] }` | Original sender | **Persisted** (`delivered_at` updated in DB) |
| `read_messages` | `{ messageIds: UUID[] }` | Original sender | **Persisted** (`read_at` updated in DB) |
| `typing` | `{ userId: UUID }` | Direct conversation partner | **Transient** (in-memory / Redis Pub/Sub) |
| `stop_typing` | `{ userId: UUID }` | Direct conversation partner | **Transient** |
| `group_typing` | `{ groupId: UUID, userId: UUID }` | All other group members | **Transient** |
| `group_stop_typing` | `{ groupId: UUID, userId: UUID }` | All other group members | **Transient** |
| `online_users` | `{ users: UUID[] }` | Connecting socket on handshake | **Redis State** (sorted set snapshot) |
| `online` | `{ userId: UUID }` | Broadcast to all connected sockets | **Redis Event** (0 -> 1 connection transition) |
| `offline` | `{ userId: UUID }` | Broadcast to all connected sockets | **Redis Event** (1 -> 0 connection transition) |
| `ack` | `{ event, status, messageId, messageIds }` | Requesting socket | Direct protocol response |
| `error` | `{ code, message }` | Requesting socket | Direct protocol response |

---

## 3. Authentication, Security & Origin Verification

### 3.1 Cookie Attributes
Verified against [backend/src/modules/auth/controller.js:7-12](file:///c:/Users/HP/Downloads/Message%20app/backend/src/modules/auth/controller.js#L7-L12):
- Cookie name: strictly `'token'`.
- `httpOnly: true`: Browser scripts cannot access `document.cookie`.
- `path: '/'`: Available across all application routes.
- `sameSite: 'lax'`: Enforced on creation and deletion.
- `secure: env.NODE_ENV === 'production'`: In development, `secure` is `false`, allowing local HTTP testing.
- `maxAge: 86400000` (24 hours).

### 3.2 JWT Token Lifecycle
- Signed in [backend/src/core/utils/jwt.js:18-29](file:///c:/Users/HP/Downloads/Message%20app/backend/src/core/utils/jwt.js#L18-L29) using `algorithm: 'HS256'`.
- Payload claim: `{ sub: userId }`.
- Default expiration: `24h` (`JWT_EXPIRES_IN`).
- WebSocket expiration: [backend/src/ws/gateway.js:554-563](file:///c:/Users/HP/Downloads/Message%20app/backend/src/ws/gateway.js#L554-L563) calculates `msUntilExpiry = authContext.exp * 1000 - Date.now()`. When expired, the socket is closed with code `4001` and reason `'AUTH_EXPIRED'`.

### 3.3 REST & WebSocket Authentication Paths
- **REST Middleware:** [backend/src/core/middleware/authenticate.js](file:///c:/Users/HP/Downloads/Message%20app/backend/src/core/middleware/authenticate.js) inspects `req.headers.cookie`. Rejects duplicate `token` cookies with HTTP 401 `UNAUTHENTICATED`. Sets `req.user = { id: session.userId }`.
- **WebSocket Upgrade:** [backend/src/ws/gateway.js:224-255](file:///c:/Users/HP/Downloads/Message%20app/backend/src/ws/gateway.js#L224-L255) inspects `req.headers.cookie`.
  - Rejects tokens in query strings (`/ws?token=...`) with HTTP 401 `Unauthorized`.
  - Rejects missing or duplicate cookies with HTTP 401 `Unauthorized`.

### 3.4 Origin & CORS Validation
- **CORS Config:** [backend/src/app.js:29-34](file:///c:/Users/HP/Downloads/Message%20app/backend/src/app.js#L29-L34) parses `env.CORS_ORIGIN` (default: `http://localhost:5173`) and sets `credentials: true`.
- **CSRF Origin Validation:** [backend/src/core/middleware/csrf.js:7-38](file:///c:/Users/HP/Downloads/Message%20app/backend/src/core/middleware/csrf.js#L7-L38) enforces that all `POST`, `PUT`, `PATCH`, and `DELETE` requests include an `Origin` header matching `CORS_ORIGIN`. Omitting `Origin` causes HTTP 403 `FORBIDDEN`.
- **WebSocket Origin Validation:** [backend/src/ws/gateway.js:186-189](file:///c:/Users/HP/Downloads/Message%20app/backend/src/ws/gateway.js#L186-L189) rejects WebSocket upgrades with HTTP 403 `Forbidden` if the `Origin` header is absent or not in `CORS_ORIGIN`.

---

## 4. Direct Messaging Verification

### 4.1 Client-Generated Message IDs & Idempotency
- **ID Generation:** Senders generate UUID `id` before dispatch.
- **Database Idempotency:** Implemented in [backend/src/modules/messages/repository.js:80-138](file:///c:/Users/HP/Downloads/Message%20app/backend/src/modules/messages/repository.js#L80-L138):
  ```sql
  INSERT INTO messages (id, sender_id, receiver_id, content)
  VALUES ($1, $2, $3, $4)
  ON CONFLICT (id) DO NOTHING
  RETURNING ...
  ```
- **Conflict Handling:** If conflict occurs, the repository selects the existing row:
  - If `sender_id`, `receiver_id`, and `content` match: returns `status: 'idempotent_duplicate'`. Sender receives the identical ACK, but no duplicate event is published to Redis Pub/Sub.
  - If any parameter differs: throws 409 `IDEMPOTENCY_CONFLICT` (`'Message ID was already used with different parameters'`).

### 4.2 Delivery Reconciliation & Reconnect History Recovery
- **Send-Time Delivery:** [backend/src/ws/gateway.js:743-759](file:///c:/Users/HP/Downloads/Message%20app/backend/src/ws/gateway.js#L743-L759) checks `isUserOnline(to)`. If online, transitions `delivered_at = now()` and publishes `delivered_messages` to the sender.
- **Reconnect Reconciliation:** [backend/src/modules/messages/service.js:232-302](file:///c:/Users/HP/Downloads/Message%20app/backend/src/modules/messages/service.js#L232-L302) locks the recipient via `pg_advisory_xact_lock`, updates pending messages where `delivered_at IS NULL` in 500-item batches to `delivered_at = now()`, and publishes `delivered_messages` to each original sender.
- **Missed-Message Recovery:** The gateway **does not push missed messages** to the reconnecting recipient. The client must call `GET /api/v1/messages?userId=<id>&limit=50` to retrieve messages missed while offline.

---

## 5. Group Messaging Verification

### 5.1 Membership & Permissions
- **Row Locking:** [backend/src/modules/groups/service.js:494](file:///c:/Users/HP/Downloads/Message%20app/backend/src/modules/groups/service.js#L494) locks the parent group row (`SELECT id, name FROM groups WHERE id = $1 FOR UPDATE`) before sending group messages, adding members, changing roles, or deleting groups.
- **Sender Authorization:** Active membership is verified before inserting into `group_messages`. Throws 403 `FORBIDDEN` if sender is not a member.
- **Admin Invariant:** Enforces that a group cannot be left without an admin ([service.js:294-303](file:///c:/Users/HP/Downloads/Message%20app/backend/src/modules/groups/service.js#L294-L303)). Removing or demoting the last `ADMIN` throws 409 `CONFLICT`.

### 5.2 Group Message Persistence & History
- Stored in `group_messages` table: `id, group_id, sender_id, content, created_at` ([005_create_group_messages.sql](file:///c:/Users/HP/Downloads/Message%20app/backend/database/migrations/005_create_group_messages.sql)).
- Backward keyset pagination supported via `GET /api/v1/groups/:groupId/messages?limit=50&before=<cursor>`.
- Returns `{ messages: [{ id, groupId, senderId, content, createdAt }], page: { limit, hasMore, nextBefore } }`.

### 5.3 Receipt Limitations
- Group messages **do not track read or delivered status**.
- There are no `delivered_at` or `read_at` columns in `group_messages`.
- Group messages in the UI can only show a single "sent" checkmark.

---

## 6. Direct Conversation Listing Limitation Analysis

### 6.1 Can Existing APIs Reconstruct a Direct Conversation List?
**Confirmed: NO.**
- The backend has no `/api/v1/conversations` or `/api/v1/chats` endpoint.
- `GET /api/v1/messages` requires `userId` as a query parameter. Calling it without `userId` returns HTTP 400 `VALIDATION_ERROR` (`userId query parameter is required`).
- `GET /api/v1/users` lists all users in the system directory, but provides no conversation metadata, no last-message timestamps, and no indication of whether a chat exists between the caller and each user.

### 6.2 Information Received from Message Events
- **Inbound Message (`receive_message`):**
  - Payload: `{ id, from, name, content, createdAt }`.
  - Provides sender UUID (`from`), sender display name (`name`), message body (`content`), and timestamp (`createdAt`).
  - Does not include recipient ID (the caller is implicit) or sender's phone number.
- **Outbound Message ACK (`ack`):**
  - Payload: `{ event: 'send_message', status: 'accepted', messageId }`.
  - Confirms message acceptance by UUID, but does not echo recipient ID, text, or timestamp. The frontend must correlate the `requestId` to local state.

### 6.3 Reconstruction on a Fresh Device
- **What CAN be reconstructed:**
  1. Group conversation list (via `GET /api/v1/groups`).
  2. Public directory of all registered users (via `GET /api/v1/users`).
  3. Conversation history with any specific user once that user is selected (via `GET /api/v1/messages?userId=<id>`).
- **What CANNOT be reconstructed on a fresh device:**
  1. The list of active direct message conversations previously held by the user.
  2. Last-message snippets and preview timestamps for direct chats.
  3. Unread message count badges across direct chats.
- **Frontend Architecture Recommendation:**
  - Maintain a local conversation index in browser storage (`IndexedDB` or `localStorage`), updating it whenever a direct message is sent or received.
  - On a fresh device with an empty cache, display an empty direct conversations state and direct the user to search the directory to start a chat.
  - Do **not** issue brute-force queries against all users in the directory, as this would produce an $O(N)$ HTTP cascade that exhausts rate limits.

---

## 7. Frontend Vite Proxy Recommendation Verification

### 7.1 Cookie Behavior Across Localhost Ports
- In RFC 6265, cookies are scoped by domain and path, not by port. `http://localhost:3000` and `http://localhost:5173` share the domain `localhost`.
- Under RFC 6265bis (Schemeful Same-Site), `http://localhost:5173` and `http://localhost:3000` share the scheme (`http`) and registrable domain (`localhost`), making them **Same-Site**, but **Cross-Origin** due to different ports.
- Subresource `fetch` requests with `credentials: 'include'` will send `SameSite=Lax` cookies across ports if CORS headers are present.
- However, for WebSocket connections (`new WebSocket('ws://localhost:3000/ws')`), browser engines (notably WebKit/Safari and privacy-hardened Firefox/Brave profiles) treat cross-port WebSocket handshakes as cross-site contexts and **omit `SameSite=Lax` cookies** from the upgrade request.
- Therefore, a reverse proxy is necessary to ensure consistent, cross-browser cookie transmission during the WebSocket handshake.

### 7.2 Required Vite Proxy Configuration
To ensure all requests originate in a strictly **same-origin** context (`http://localhost:5173/api/...` and `ws://localhost:5173/ws`), configure `vite.config.js`:

```javascript
import { defineConfig } from 'vite';

export default defineConfig({
  server: {
    port: 5173,
    proxy: {
      '/api': {
        target: 'http://localhost:3000',
        changeOrigin: true,
      },
      '/ws': {
        target: 'ws://localhost:3000',
        ws: true,
        changeOrigin: true,
      },
      '/health': {
        target: 'http://localhost:3000',
        changeOrigin: true,
      },
    },
  },
});
```

*Note on `changeOrigin: true` and Origin Header:*
In Vite dev server proxying, `changeOrigin: true` rewrites the `Host` header to `localhost:3000`, while the browser's `Origin: http://localhost:5173` header is preserved. This satisfies the backend's `validateOrigin` middleware and `CORS_ORIGIN` allowlist.

---

## 8. Specific Discrepancies & Required Corrections

The following specific corrections should be noted against the four integration documents:

### Discrepancy 1: OpenAPI Swagger UI Path Prefixing
- **Document & Section:** `FRONTEND_API_CONTRACT.md`, Section 1.1; `FRONTEND_RISKS_AND_DEPENDENCIES.md`, Section 4.1.
- **Source File & Function:** [backend/src/app.js:93-100, 409, 772-775](file:///c:/Users/HP/Downloads/Message%20app/backend/src/app.js#L93-L100).
- **Explanation:** In `app.js`, the OpenAPI spec defines `servers: [{ url: '/api/v1' }]`, while group paths are declared with the prefix included (`/api/v1/groups...`). In Swagger UI (`/api/docs`), this resolves to `/api/v1/api/v1/groups`. Additionally, `/health/live` and `/health/ready` are listed under `paths` in OpenAPI, but mounted at the Express root (`/health/live`).
- **Correction:** The frontend must target the actual Express routes (`/api/v1/groups`, `/health/live`), not the duplicated Swagger paths.

### Discrepancy 2: User Directory Pagination Structure
- **Document & Section:** `FRONTEND_API_CONTRACT.md`, Section 4.1.
- **Source File & Function:** [backend/src/modules/users/service.js:41-47](file:///c:/Users/HP/Downloads/Message%20app/backend/src/modules/users/service.js#L41-L47).
- **Explanation:** Unlike message history endpoints which return `{ limit, hasMore, nextBefore }`, the directory pagination object returns only `{ limit, nextCursor }`. There is no `hasMore` boolean in `GET /api/v1/users`.
- **Correction:** Frontend directory pagination logic must evaluate `page.nextCursor !== null` rather than checking `page.hasMore`.

### Discrepancy 3: Read Messages ACK Status String
- **Document & Section:** `FRONTEND_WEBSOCKET_CONTRACT.md`, Section 4.3.
- **Source File & Function:** [backend/src/ws/validator.js:535-544](file:///c:/Users/HP/Downloads/Message%20app/backend/src/ws/validator.js#L535-L544).
- **Explanation:** The acknowledgment frame for `read_messages` returns `status: 'ok'`, whereas message sends return `status: 'accepted'`.
- **Correction:** Frontend ACK handlers must accept `status: 'ok'` for `read_messages` and `status: 'accepted'` for `send_message` and `send_group_message`.

### Discrepancy 4: Direct Typing Indicator Payload Asymmetry
- **Document & Section:** `FRONTEND_WEBSOCKET_CONTRACT.md`, Section 4.4 and Section 5.8.
- **Source File & Function:** [backend/src/ws/validator.js:333-339, 359-364](file:///c:/Users/HP/Downloads/Message%20app/backend/src/ws/validator.js#L333-L339).
- **Explanation:** When sending a typing indicator, the client transmits `{ type: 'typing', payload: { to: '<partnerId>' } }`. When the partner receives the indicator, the server pushes `{ type: 'typing', payload: { userId: '<senderId>' } }`.
- **Correction:** Frontend must send property `to` when emitting typing events, but listen for property `userId` on inbound typing frames.

---

## 9. Conclusion & Readiness

The second-pass verification confirms that the core specifications in `FRONTEND_API_CONTRACT.md`, `FRONTEND_WEBSOCKET_CONTRACT.md`, `FRONTEND_INTEGRATION_MAP.md`, and `FRONTEND_RISKS_AND_DEPENDENCIES.md` accurately represent the actual backend implementation. The architectural boundaries, unsupported capabilities, and protocol details documented in this report provide a complete baseline for starting Relay Frontend V1 planning.
