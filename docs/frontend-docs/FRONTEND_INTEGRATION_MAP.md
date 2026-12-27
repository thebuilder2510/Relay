# Relay Frontend Integration Map (V1)

This document maps every primary frontend user workflow to its exact backend REST endpoints, WebSocket events, and backend architecture components.

---

## Workflow Matrix Overview

| Workflow | Primary Transport | REST Endpoints Involved | WebSocket Events Involved | Key Backend Components |
| :--- | :--- | :--- | :--- | :--- |
| **1. Registration** | REST | `POST /api/v1/auth/signup` | None | `authRouter`, `authService`, `authRepository`, PostgreSQL `users` |
| **2. Login** | REST | `POST /api/v1/auth/signin` | None | `authRouter`, `authService`, Argon2, PostgreSQL `users` |
| **3. Logout** | REST + WS | `POST /api/v1/auth/signout` | Socket Close (Client-side) | `authRouter`, `connectionManager`, `presenceService` |
| **4. Session Recovery** | REST -> WS | `GET /api/v1/auth/me` | Connect `/ws` | `authenticate`, `authService`, `createWebSocketGateway` |
| **5. User Search** | REST | `GET /api/v1/users` | None | `usersRouter`, `usersService`, `usersRepository` |
| **6. Conversation Listing** | REST | `GET /api/v1/conversations`, `GET /api/v1/groups` | `receive_message`, `receive_group_message` | `conversationsService`, `groupsService` |
| **7. Direct Messaging** | WebSocket | None (Send) | `send_message`, `ack`, `receive_message`, `delivered_messages` | `messagesService`, `messagesRepository`, `pubsub`, Redis, PostgreSQL |
| **8. Message History** | REST | `GET /api/v1/messages` | None | `messagesRouter`, `messagesService`, `messagesRepository` |
| **9. Group Management** | REST | `POST/GET/DELETE /api/v1/groups...` | None | `groupsService`, `groupsRepository`, `membershipCache`, `pubsub` |
| **10. Group Messaging** | WebSocket | None (Send) | `send_group_message`, `ack`, `receive_group_message` | `groupsService`, `groupsRepository`, `pubsub`, PostgreSQL |
| **11. Typing Indicators** | WebSocket | None | `typing`, `stop_typing`, `group_typing`, `group_stop_typing` | `gateway`, `pubsub`, Redis (Transient) |
| **12. Online Presence** | WebSocket | None | `online_users`, `online`, `offline` | `presenceService`, `presenceSweeper`, Redis sorted sets |
| **13. Read Receipts** | WebSocket | None (Send) | `read_messages`, `ack`, `read_messages` (push) | `messagesService`, `messagesRepository`, PostgreSQL, `pubsub` |
| **14. Delivery Reconciliation**| WS (Trigger) + REST | `GET /api/v1/messages` (Client Sync) | `delivered_messages` (Sender Push) | `messagesService.reconcilePendingDeliveries`, Advisory Locks |
| **15. WS Reconnection** | WS + REST | `GET /api/v1/messages`, `GET /api/v1/groups/...` | Handshake `/ws`, `online_users` | `gateway`, `connectionManager`, `reconcilePendingDeliveries` |

---

## Detailed Workflow Implementations

### 1. Registration Workflow
- **Frontend Action:** User fills out Name, International Phone Number (with leading `+`), and Password (12–128 characters), then submits the signup form.
- **REST Endpoints:** `POST /api/v1/auth/signup`
- **Headers:** `Content-Type: application/json`, `Origin: <trusted_origin>`.
- **Backend Components:**
  - `validateOrigin` verifies CSRF origin header.
  - `signupIpLimiter` (5 req / 900s) and `signupIdentifierLimiter` (5 req / 900s per HMAC-phone) rate limit the request.
  - `signupSchema` validates phone via `libphonenumber-js` and counts Unicode code points in password.
  - `authService.signup` hashes password with Argon2id (`ARGON2_MEMORY_KB=19456`, `ARGON2_TIME_COST=2`, `ARGON2_PARALLELISM=1`).
  - `authRepository.create` inserts row into PostgreSQL `users` table.
  - `signToken` creates HS256 JWT containing `{ sub: user.id }`.
  - `authController` sets HTTP-only `token` cookie.
- **Frontend Follow-Up:** Frontend stores user profile (`{ id, name, number }`) in state and initiates the WebSocket connection.

---

### 2. Login Workflow
- **Frontend Action:** User enters normalized E.164 phone number and password.
- **REST Endpoints:** `POST /api/v1/auth/signin`
- **Headers:** `Content-Type: application/json`, `Origin: <trusted_origin>`.
- **Backend Components:**
  - `signinIpLimiter` (10 / 900s) and `signinIdentifierLimiter` (10 / 900s) rate limit the request.
  - `authService.signin` executes dummy Argon2 verification if user does not exist to prevent user-enumeration timing leaks.
  - If password matches, sets `token` cookie and returns user profile.
- **Frontend Follow-Up:** Stores user profile in memory and initiates WebSocket connection.

---

### 3. Logout Workflow
- **Frontend Action:** User clicks "Sign Out".
- **REST Endpoints:** `POST /api/v1/auth/signout`
- **WebSocket Action:** Frontend explicitly closes the active WebSocket connection (`ws.close(1000, "User logged out")`).
- **Backend Components:**
  - `authController.signout` clears the `token` cookie by setting `Expires: Thu, 01 Jan 1970 00:00:00 GMT`.
  - Closing the WebSocket triggers socket cleanup in [gateway.js](file:///c:/Users/HP/Downloads/Message%20app/backend/src/ws/gateway.js#L406): removes the connection from `connectionManager` and removes the presence lease from Redis via `removeLease.lua`. If no other connections remain, publishes `presence.offline`.
- **Frontend Follow-Up:** Wipes local user state, clears cached conversation data, and redirects to `/signin`.

---

### 4. Session Recovery (Cold Start / Refresh)
- **Frontend Action:** On application load, the frontend checks if an active session exists.
- **REST Endpoints:** `GET /api/v1/auth/me` (with `credentials: 'include'`).
- **Backend Components:**
  - `authenticate` middleware extracts `token` from `Cookie: token=...` and verifies signature and expiration.
  - `authService.me` fetches `{ id, name, number }` from PostgreSQL `users`.
- **Decision Branch:**
  - If HTTP 200: User is authenticated. Populate application state and open WebSocket connection to `/ws`.
  - If HTTP 401: No valid session. Redirect to `/signin`.

---

### 5. User Search & Directory Exploration
- **Frontend Action:** User opens the "Start New Chat" modal or types in the contact search bar.
- **REST Endpoints:** `GET /api/v1/users?search=<prefix>&limit=50&cursor=<cursor>`
- **Backend Components:**
  - `usersRepository.listUsers` runs `SELECT id, name FROM users WHERE id != $callerId AND name ILIKE $prefix% ORDER BY created_at ASC, id ASC LIMIT $limit + 1`.
  - Returns keyset-paginated results with `nextCursor`. Phone numbers are excluded to safeguard user privacy.
- **Frontend Usage:** Renders the contact list. Clicking a user navigates to direct chat with that `userId`.

---

### 6. Conversation Listing
- **Direct Chats:**
  - Retrieve persistent direct conversations via `GET /api/v1/conversations?limit=50&cursor=<cursor>`.
  - Returns keyset-paginated list of direct conversations ordered by activity (`last_message_at DESC`), exposing `otherParticipant` (`id`, `name`), `lastMessage` (`id`, `senderId`, `content`, `createdAt`), and `page` (`limit`, `nextCursor`).
  - Supports cross-device and cold-start synchronization out of the box.
- **Groups:**
  - Retrieve joined groups via `GET /api/v1/groups`. Returns `{ groups: [{ id, name, role }] }`.
- **Real-Time Sidebar Updates:**
  - Whenever a `receive_message` frame arrives via WebSocket or a direct message is sent and acknowledged, update that contact's activity and latest message preview in state.
  - Discover new participants via User Search (`GET /api/v1/users`).

---

### 7. Direct Messaging
- **Frontend Send Flow:**
  1. Generate a client-side message UUID (`id = crypto.randomUUID()`) and correlated request UUID (`requestId = crypto.randomUUID()`).
  2. Render the message optimistically in the UI with a "sending" status.
  3. Transmit WebSocket frame:
     ```json
     {
       "type": "send_message",
       "requestId": "req-uuid",
       "payload": {
         "id": "msg-uuid",
         "to": "recipient-user-uuid",
         "content": "Message text"
       }
     }
     ```
  4. Server checks rate limit (30/60s), executes `messagesRepository.createDirectMessageWithIdempotency` (`ON CONFLICT (id) DO NOTHING` in PostgreSQL `messages` table).
  5. Server returns `{ type: 'ack', requestId, payload: { event: 'send_message', status: 'accepted', messageId } }`.
  6. Frontend updates message status from "sending" to "sent" (single checkmark).
- **Recipient Ingress Flow:**
  1. Recipient's active WebSocket gateway receives `message.created` from Redis Pub/Sub.
  2. Server pushes frame:
     ```json
     {
       "type": "receive_message",
       "payload": {
         "id": "msg-uuid",
         "from": "sender-uuid",
         "name": "Sender Name",
         "content": "Message text",
         "createdAt": "2026-11-18T10:15:30.123456Z"
       }
     }
     ```
  3. Recipient frontend appends message to chat thread and plays notification sound.
  4. If recipient has this conversation open, frontend dispatches `read_messages` (see Workflow 13).
- **Send-Time Delivery Notification:**
  If the recipient was online when the message was inserted, the server automatically executes `markDeliveredAtSend` and pushes a `delivered_messages` frame to the sender. Sender UI updates checkmark to "delivered" (double checkmarks).

---

### 8. Message History Pagination
- **Direct Chat:** `GET /api/v1/messages?userId=<targetUserId>&limit=50&before=<nextBefore>`
- **Group Chat:** `GET /api/v1/groups/:groupId/messages?limit=50&before=<nextBefore>`
- **Pagination Direction:**
  - Initial load: Call without `before`. Receives the most recent 50 messages, ordered oldest-to-newest (`page.hasMore: true/false`, `page.nextBefore: "cursor"`).
  - Infinite Scroll Up (Older Messages): When user scrolls to top of chat container, pass `before = page.nextBefore`. Prepend returned messages to the top of the chat view.
  - When `page.hasMore === false`, detach scroll listener.

---

### 9. Group Creation and Management
- **Create Group:** `POST /api/v1/groups` with `{ name, memberIds }`.
  - Backend inserts into `groups` table, adds creator as `ADMIN`, adds initial members as `MEMBER`.
- **View Group Roster:** `GET /api/v1/groups/:groupId`. Displays members and their roles (`ADMIN` or `MEMBER`).
- **Add Member:** `POST /api/v1/groups/:groupId/members` with `{ userId }`. Only allowed for `ADMIN`.
- **Change Member Role:** `PATCH /api/v1/groups/:groupId/members/:userId` with `{ role: 'ADMIN' | 'MEMBER' }`. Backend prevents demoting the last admin.
- **Leave Group / Remove Member:** `DELETE /api/v1/groups/:groupId/members/:userId`. Allowed if admin or self. Backend prevents removing the last admin.
- **Delete Group:** `DELETE /api/v1/groups/:groupId`. Only allowed for `ADMIN`. Cascades to all members and messages.

---

### 10. Group Messaging
- **Frontend Send Flow:**
  1. Generate message UUID and request UUID.
  2. Send frame:
     ```json
     {
       "type": "send_group_message",
       "requestId": "req-uuid",
       "payload": {
         "id": "msg-uuid",
         "groupId": "group-uuid",
         "content": "Message text"
       }
     }
     ```
  3. Server acquires pessimistic row lock on `groups` row, verifies sender membership, executes idempotent insert into `group_messages`.
  4. Server replies with ACK (`status: 'accepted'`).
- **Recipient Ingress Flow:**
  1. Group members receive:
     ```json
     {
       "type": "receive_group_message",
       "payload": {
         "id": "msg-uuid",
         "groupId": "group-uuid",
         "groupName": "Group Name",
         "from": "sender-uuid",
         "name": "Sender Name",
         "content": "Message text",
         "createdAt": "2026-11-18T10:15:30.123456Z"
       }
     }
     ```
  2. **Note on Group Receipts:** Group messages do **not** have delivery or read receipts in the Relay V1 backend.

---

### 11. Typing Indicators
- **Direct Messaging Typing:**
  - When user types in input field, send `{ "type": "typing", "requestId": "...", "payload": { "to": "..." } }`.
  - Debounce/rate limit locally to avoid exceeding server rate limit (5 events / 1s).
  - When user stops typing for > 2 seconds or clears input, send `{ "type": "stop_typing", "requestId": "...", "payload": { "to": "..." } }`.
  - Recipient receives `{ "type": "typing", "payload": { "userId": "..." } }` and displays `"User is typing..."` with a 3-second fallback clearing timer.
- **Group Typing:**
  - Send `{ "type": "group_typing", "requestId": "...", "payload": { "groupId": "..." } }`.
  - Group members receive `{ "type": "group_typing", "payload": { "groupId": "...", "userId": "..." } }`.

---

### 12. Online/Offline Presence Tracking
- **Initial Connection:**
  Upon WebSocket open, the client receives:
  ```json
  {
    "type": "online_users",
    "payload": {
      "users": ["uuid-1", "uuid-2", "uuid-3"]
    }
  }
  ```
  Store these IDs in a reactive `Set<string>` in frontend state (`onlineUserIds`).
- **Real-Time Transitions:**
  - When `{ "type": "online", "payload": { "userId": "uuid-4" } }` arrives: add `uuid-4` to `onlineUserIds`.
  - When `{ "type": "offline", "payload": { "userId": "uuid-2" } }` arrives: remove `uuid-2` from `onlineUserIds`.
- **UI Presentation:**
  Render a green badge or status indicator next to contacts whose `id` exists in `onlineUserIds`.

---

### 13. Read Receipts
- **Trigger:** When direct messages from a conversation partner are rendered in the visible viewport.
- **Frontend Action:**
  Collect up to 100 unread message UUIDs received from `to`, and transmit:
  ```json
  {
    "type": "read_messages",
    "requestId": "req-uuid",
    "payload": {
      "to": "partner-uuid",
      "messageIds": ["msg-1", "msg-2"]
    }
  }
  ```
- **Acknowledgment:** Caller receives ACK confirming the IDs updated.
- **Original Sender Push:**
  The original sender receives:
  ```json
  {
    "type": "read_messages",
    "payload": {
      "messageIds": ["msg-1", "msg-2"]
    }
  }
  ```
  Sender updates those message statuses to "read" (colored/blue double checkmarks).

---

### 14. Delivery Reconciliation
- **Server Background Action:**
  When a user connects to `/ws`, the server automatically reconciles all direct messages sent to them while offline:
  - Updates `delivered_at = now()` in PostgreSQL `messages`.
  - Dispatches `delivered_messages` frames to each original sender across Redis Pub/Sub.
- **Sender Notification:**
  The sender's WebSocket receives `{ "type": "delivered_messages", "payload": { "messageIds": [...] } }`, updating checkmarks to "delivered".

---

### 15. WebSocket Reconnection & Missed-Message Recovery
- **Reconnection Strategy:**
  1. On unexpected close or network error, initiate reconnection using exponential backoff with jitter (e.g., 1s, 2s, 4s, 8s, up to 30s).
  2. Respect server rate limit on handshakes (max 10 attempts per user per 60s).
- **Post-Reconnection State Recovery:**
  1. Re-establish `/ws`. The server automatically issues a fresh `online_users` snapshot and triggers delivery reconciliation for pending inbound messages.
  2. **Re-fetch Active Threads:** To recover messages sent during the disconnected window, call REST endpoints for currently visible/active chats:
     - `GET /api/v1/messages?userId=<id>&limit=50`
     - `GET /api/v1/groups/:groupId/messages?limit=50`
  3. Merge any new messages into local state by deduplicating on message `id`.
