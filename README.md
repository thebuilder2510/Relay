# Relay

Relay is a fault-tolerant, real-time direct and group messaging platform built with **Node.js**, **Express**, **PostgreSQL**, **Redis**, **native WebSockets (`ws`)**, and **React 18 + Vite**, orchestrated locally with **Docker Compose**.

Rather than relying on fire-and-forget socket emits or naive optimistic UI updates, Relay is engineered around **deterministic message ordering**, **idempotent persistence**, **keyset-paginated recovery**, **atomic Redis Lua presence leases**, and **strict client/server lifecycle isolation**.

---

## Architecture Overview

```mermaid
flowchart LR
    subgraph Client["Frontend (React 18 + Vite)"]
        UI["UI (Sidebar, ChatPage, Modals, Banner)"]
        PRES["PresenceContext<br/>(Pre-snapshot buffering)"]
        TYP["TypingContext<br/>(2.5s throttle / 3.0s debounce)"]
        FIFO["fifoQueueEngine<br/>(Single-lane HOL blocking)"]
        WSC["WebSocketContext<br/>(4-way frame validation)"]

        UI --> PRES
        UI --> TYP
        UI --> FIFO
        FIFO --> WSC
        TYP -.->|Bypasses FIFO| WSC
    end

    subgraph Backend["Backend (Node.js Modular Monolith)"]
        API["Express REST API<br/>(/api/v1/*, /health/*, /api/docs)"]
        WSG["WebSocket Gateway (ws)<br/>(/ws, Cookie JWT + Origin checks)"]
        MOD["Modules: auth, users, conversations,<br/>messages, groups, presence"]

        WSC <-->|HTTP + HttpOnly Cookie| API
        WSC <-->|Authenticated WS Frames| WSG
        API --> MOD
        WSG --> MOD
    end

    subgraph Data["Data & Real-Time State"]
        PG[(PostgreSQL 16<br/>Raw SQL, CTEs, Advisory Locks)]
        RED[(Redis 7<br/>Pub/Sub, Lua Leases, Rate Limits)]

        MOD <--> PG
        MOD <--> RED
        WSG <--> RED
    end
```

---

## Implemented Capabilities

### Backend (`backend/`)
- **Modular Monolith (`Routes → Controllers → Services → Repositories`):** Clean separation across `auth`, `users`, `conversations`, `messages`, `groups`, and `presence`.
- **Authentication & Security:**
  - International E.164 phone-number parsing & canonicalization via `libphonenumber-js`.
  - **Argon2id** password hashing (`19456` KB memory, time cost `2`, parallelism `1`).
  - `HttpOnly`, `SameSite=Lax` (`Secure` in `production`) HS256 JWT cookies, paired with Origin validation on mutating HTTP requests and WebSocket upgrades.
  - Redis-backed sliding-window rate limiters (IP, HMAC-hashed phone identifier, user, and WebSocket handshake dimensions) that fail closed (`503`) if Redis is unavailable.
- **PostgreSQL Persistence & Raw SQL (`pg`):**
  - Parameterized SQL migrations (`001`–`007`) tracking `users`, `groups`, `group_members`, `messages`, `group_messages`, `direct_conversations`, and composite indexes.
  - Atomic idempotent message inserts (`ON CONFLICT (id) DO NOTHING`) using client-generated UUIDs.
  - Backward **keyset pagination** (`(created_at, id) < ($1, $2)`) across users, conversations, direct messages, and group history.
  - Row-locking CTEs for atomic read/delivery receipt transitions and 64-bit SHA-256 derived PostgreSQL advisory locks (`pg_try_advisory_xact_lock`) for reconnect delivery reconciliation.
- **WebSocket Gateway (`ws`) & Redis Integration:**
  - Authenticated `/ws` upgrades validating Origin headers, cookie JWTs, IP/user handshake limits, and max connections (`5` per user, `20` per IP).
  - **Redis Pub/Sub** across three channels (`relay:pubsub:messages`, `relay:pubsub:membership`, `relay:pubsub:presence`) for cross-instance fan-out.
  - **Redis Presence Engine** backed by server-side `TIME` and atomic Lua scripts (`createLease.lua`, `refreshLease.lua`, `removeLease.lua`, `sweepUser.lua`) plus a background `PresenceSweeper`.
  - **Operational Endpoints & Graceful Shutdown:** `/health/live`, `/health/ready` (verifies PostgreSQL `SELECT 1` and Redis `PING` within 2s), Swagger UI at `/api/docs`, Pino structured JSON logging with credential redaction, and `SIGTERM`/`SIGINT` cleanup with a 10s watchdog.

### Frontend (`frontend/`)
- **React 18 + Vite + Tailwind CSS:** Protected SPA routing (`/`, `/dm/:userId`, `/group/:groupId`, `/login`, `/register`, `/diagnostic`).
- **Single-Lane Outbound FIFO Queue (`fifoQueueEngine.js`):**
  - Interleaves direct and group messages in strict submission order with **Head-of-Line (HOL) blocking** (single in-flight message at a time).
  - Preserves original client message UUID across retries while issuing fresh protocol `requestId`s.
  - Pauses on ACK timeout or disconnect and exposes manual **Retry** and **Discard** actions.
- **Bounded Keyset Reconnect Recovery (`WebSocketContext.jsx`):**
  - Searches backward REST history (`limit: 50`, bounded to `5` pages) without clock-skew-prone timestamp comparisons.
  - Classifies unresolved queue heads into `FOUND`, `NOT_FOUND`, or `INCONCLUSIVE` (leaves head paused without unsafe auto-retry), guarded by an engine-level `isReconciling` lock and account/session generation checks.
- **4-Way Inbound Frame Validation:**
  - Rejects inbound `ws.onmessage` frames unless `socketSessionGen === sessionGenRef.current`, `socketConnGen === activeConnectionGenRef.current`, `wsRef.current === ws`, and `ws.readyState === WebSocket.OPEN`.
- **Real-Time Presence (`PresenceContext.jsx`):**
  - Subscribes to `online_users`, `online`, and `offline` events, buffering pre-snapshot deltas to resolve Redis lease vs. Pub/Sub handshake race conditions, and isolating state by session and connection generation.
- **Direct & Group Typing Indicators (`TypingContext.jsx`):**
  - Bypasses the FIFO queue to avoid HOL blocking.
  - Dispatches immediately on first stroke, throttles outbound refresh frames to `2.5s`, and resets a `3.0s` inactivity debounce timer on **every keystroke** (even throttled ones).
  - Emits `stop_typing` immediately on submit, clear, conversation switch, or unmount; expires inbound indicators after `5.0s` or immediately on message receipt.
  - Resolves group typing display names from `GroupChatContext`'s in-memory member cache with fallback labels (zero extra REST requests).
- **Group Management & Read Receipts:**
  - Create groups, add/remove members, promote/demote roles (enforcing last-admin invariant), leave groups, and update sidebar previews monotonically (`updateGroupActivity`).
  - Batched direct-message read receipts (`<= 100` IDs) with three-state tracking (`unconfirmed`, `in-flight`, `confirmed`).
- **Accessible Connection Banner (`ConnectionBanner.jsx`):**
  - Hidden on initial boot and steady state; tracks reconnect progress (`attempt X of 10`) after drops and offers manual reconnect after retry exhaustion.

---

## Project Structure

```text
.
├── backend/
│   ├── database/
│   │   ├── migrate.js                  # Advisory-locked transactional SQL migration runner
│   │   └── migrations/                 # 001–007 SQL schema & index migrations
│   ├── scripts/
│   │   └── smoke.js                    # Backend API, WS, Redis & PostgreSQL verification script
│   ├── src/
│   │   ├── app.js                      # Express app, middleware, /health/*, /api/docs, routes
│   │   ├── bootstrap.js                # Shared composition root (cache, pubsub, gateway, sweeper)
│   │   ├── index.js                    # HTTP/WS startup & graceful shutdown handler
│   │   ├── config/                     # env.js (Zod validation), db.js (pg Pool), redis.js (ioredis)
│   │   ├── core/                       # errors/, middleware/ (auth, csrf, rateLimiter, validate), utils/
│   │   ├── modules/                    # auth, conversations, groups, messages, presence (incl. lua/), users
│   │   └── ws/                         # gateway.js, pubsub.js, connectionManager.js, validator.js, send.js
│   ├── .dockerignore
│   ├── Dockerfile                      # Node 22-alpine non-root backend image
│   └── package.json
├── frontend/
│   ├── src/
│   │   ├── api/                        # Axios client & REST endpoints (auth, users, conversations, messages, groups)
│   │   ├── components/                 # UI primitives, modals, ConnectionBanner, MessageComposer, MessageItem
│   │   ├── context/                    # Auth, WebSocket, Presence, Typing, DirectChat, GroupChat, fifoQueueEngine
│   │   ├── hooks/                      # Context hooks + useDirectMessages / useGroupMessages
│   │   ├── layout/                     # AppLayout, Sidebar, MainContent, ConversationItem
│   │   ├── pages/                      # Login, Register, EmptyChat, ChatPage, DiagnosticPage, NotFound
│   │   ├── utils/                      # Local storage helpers
│   │   ├── App.jsx
│   │   └── main.jsx
│   ├── test/                           # 9 Node.js test suites (79 unit/integration tests)
│   ├── .dockerignore
│   ├── Dockerfile                      # Local Vite dev container (see Docker Status note below)
│   ├── vite.config.js                  # Dev proxy (/api, /ws, /health -> http://backend:3000)
│   └── package.json
├── docs/
│   ├── learning/                       # Step-by-step FE-001..FE-008 & TASK_001..019 records
│   ├── Loop docs/                      # PROJECT_SPEC.md, ARCHITECTURE.md, API_SPEC.md, DATABASE.md, WEBSOCKET_SPEC.md
│   └── Tasks/                          # Detailed task specifications
├── docker-compose.yml                  # Local multi-container stack (postgres, redis, migration, backend, frontend)
├── Docker Setup Guide.md               # Local Docker workflow instructions
├── .env.example                        # Root environment template
└── package.json                        # Root convenience scripts (start, migrate, smoke)
```

---

## Docker & Local Infrastructure (`docker-compose.yml`)

`docker-compose.yml` defines a 5-service local development stack:

| Service | Image / Build | Port(s) | Purpose & Startup Ordering |
|---|---|---|---|
| `postgres` | `postgres:16-alpine` | `5433:5432` | Persistent database (`postgres_data` volume), `pg_isready` healthcheck |
| `redis` | `redis:7-alpine` | `6379:6379` | Pub/Sub, presence leases & rate limiting, `redis-cli ping` healthcheck |
| `migration` | `./backend/Dockerfile` | — | Ephemeral init-container (`restart: "no"`) running `node database/migrate.js` after `postgres` is healthy |
| `backend` | `./backend/Dockerfile` | `3000:3000` | Runs under non-root `node` user after `postgres`, `redis`, and `migration` (`service_completed_successfully`); healthcheck polls `/health/ready` |
| `frontend` | `./frontend/Dockerfile` | `5173:5173` | Vite dev server with bind mount `./frontend:/app` and proxy to `http://backend:3000` |

> **Current Docker Scope Note:** The existing `docker-compose.yml` and `frontend/Dockerfile` are configured for **local development**, not production deployment. Specifically, `frontend/Dockerfile` runs the Vite dev server (`npm run dev`), `docker-compose.yml` mounts local source directories and exposes internal DB/Redis ports with development env defaults, and no reverse proxy (Caddy/Nginx) or TLS termination is configured yet.

---

## Getting Started (Local Development)

### Prerequisites
- **Docker Desktop** (for containerized PostgreSQL, Redis, and app stack)
- **Node.js v22+** and **npm v10+** (if running scripts/tests on host)

### 1. Configure Environment
Copy the root environment template:
```bash
cp .env.example .env
```

Key environment variables (`backend/src/config/env.js` validates all backend config with Zod on startup):
- `NODE_ENV`, `PORT` (`3000`)
- `DATABASE_URL`, `POSTGRES_HOST`, `POSTGRES_PORT`, `POSTGRES_USER`, `POSTGRES_PASSWORD`, `POSTGRES_DB`
- `REDIS_URL`, `REDIS_HOST`, `REDIS_PORT`
- `JWT_SECRET`, `COOKIE_SECRET` (minimum 32 characters each), `JWT_EXPIRES_IN` (`24h`)
- `CORS_ORIGIN` (`http://localhost:5173`), `TRUST_PROXY` (`false` locally)
- `RATE_LIMIT_ENABLED`, `RATE_LIMIT_HMAC_SECRET` (required in `production`, min 32 chars)
- Presence & WS tuning: `WS_MAX_CONNECTIONS_PER_USER`, `WS_MAX_CONNECTIONS_PER_IP`, `WS_MAX_FRAME_BYTES`, `GROUP_MAX_MEMBERS`, `PRESENCE_*`, `MEMBERSHIP_CACHE_*`

### 2. Run with Docker Compose

Start the full local stack:
```bash
docker compose up --build
```

Or run only PostgreSQL and Redis in Docker while running migrations/services locally:
```bash
docker compose up -d postgres redis
npm run migrate
```

Once running:
- **Frontend UI:** `http://localhost:5173`
- **Backend API & Swagger Docs:** `http://localhost:3000/api/docs`
- **Health Checks:** `http://localhost:3000/health/live` and `http://localhost:3000/health/ready`

See [Docker Setup Guide.md](Docker%20Setup%20Guide.md) for `psql`, `redis-cli`, log streaming, and volume teardown commands.

---

## API & WebSocket Surface

### REST Endpoints (`/api/v1`)
- **Health:** `GET /health/live`, `GET /health/ready`
- **Auth:** `POST /auth/signup`, `POST /auth/signin`, `POST /auth/signout`, `GET /auth/me`
- **Users:** `GET /users` (keyset paginated, optional name-prefix search)
- **Conversations:** `GET /conversations` (persistent direct conversations sorted by latest activity, keyset paginated)
- **Direct Messages:** `GET /messages` (keyset paginated direct history)
- **Groups:** `POST /groups`, `GET /groups`, `GET /groups/:groupId`, `DELETE /groups/:groupId`, `GET /groups/:groupId/messages`, `POST /groups/:groupId/members`, `PATCH /groups/:groupId/members/:userId`, `DELETE /groups/:groupId/members/:userId`

### WebSocket Events (`/ws`)
- **Inbound (Client → Server):** `send_message`, `send_group_message`, `read_messages`, `typing`, `stop_typing`, `group_typing`, `group_stop_typing`
- **Outbound (Server → Client):** `ack`, `error`, `receive_message`, `receive_group_message`, `delivered_messages`, `read_messages`, `typing`, `stop_typing`, `group_typing`, `group_stop_typing`, `online_users`, `online`, `offline`

---

## Database Schema & Migrations

Migrations live in `backend/database/migrations/` and are executed sequentially inside per-file transactions under a PostgreSQL session advisory lock (`backend/database/migrate.js`):

1. `001_create_users.sql` — `users` table (UUID PK, unique normalized E.164 `number`, Argon2id `password_hash`)
2. `002_create_groups.sql` — `groups` table
3. `003_create_group_members.sql` — `group_members` (`ADMIN` / `MEMBER` role constraint)
4. `004_create_messages.sql` — `messages` table (client-generated UUID PK, `delivered_at`, `read_at` invariants)
5. `005_create_group_messages.sql` — `group_messages` table
6. `006_add_integrity_constraints_and_indexes.sql` — Composite history indexes & partial undelivered/unread indexes
7. `007_create_direct_conversations.sql` — `direct_conversations` table (`user1_id < user2_id` canonical pair) + backfill

Run migrations from the repo root:
```bash
npm run migrate
# or via Docker:
docker compose run --rm migration
```

---

## Testing & Verification

### Frontend Automated Tests (79 tests across 9 suites)
Frontend tests run with Node's native test runner using an ESM/JSX loader (`frontend/test/register.js`) against deterministic in-memory mocks:

```bash
node --import ./frontend/test/register.js --test frontend/test/*.test.js
```

Test suites in `frontend/test/`:
- `fifoQueue.test.js` (20 tests) — Single-lane FIFO ordering, HOL blocking, ACK settlement, timeout pauses
- `reconnectRecovery.test.js` (12 tests) — Bounded keyset recovery, `FOUND`/`NOT_FOUND`/`INCONCLUSIVE`, `isReconciling` guard, account-switch races
- `typing.test.js` (11 tests) — `2.5s` throttle, `3.0s` debounce reset on every stroke, `5.0s` decay, message clear, group cache fallback
- `presence.test.js` (9 tests) — Snapshot initialization, pre-snapshot delta buffering, stale generation rejection
- `groupChat.test.js` (6 tests) — Group state, permissions, monotonic activity ordering
- `connectionBanner.test.js` (6 tests) — Initial/connected hiding, retry counter, 10th-attempt state, exhaustion banner
- `frameValidation.test.js` (6 tests) — 4-way `ws.onmessage` liveness & generation validation
- `receipts.test.js` (5 tests) — Three-state receipt tracking, batch chunking, cross-device sync
- `integration.test.js` (4 tests) — End-to-end ACK dispatch, conversation sorting, pagination, message deduplication

### Frontend Production Build
```bash
npm --prefix frontend run build
```

### Backend Verification Script (`backend/scripts/smoke.js`)
The backend includes an end-to-end verification script testing migrations, rate limiters, JWT auth, REST APIs, WebSockets, Redis Pub/Sub, Lua presence leases, and delivery reconciliation. It requires running PostgreSQL and Redis instances (matching `.env`):
```bash
npm run smoke
```

> **Verification Scope Note:** The 79 frontend tests run with deterministic mocks and verify frontend state machines without a live backend. Live multi-client runtime verification requires running PostgreSQL and Redis instances (e.g., via Docker Compose).

---

## Documentation

- Architecture & Specifications: [docs/Loop docs/PROJECT_SPEC.md](docs/Loop%20docs/PROJECT_SPEC.md), [docs/Loop docs/ARCHITECTURE.md](docs/Loop%20docs/ARCHITECTURE.md), [docs/Loop docs/API_SPEC.md](docs/Loop%20docs/API_SPEC.md), [docs/Loop docs/DATABASE.md](docs/Loop%20docs/DATABASE.md), [docs/Loop docs/WEBSOCKET_SPEC.md](docs/Loop%20docs/WEBSOCKET_SPEC.md)
- Frontend Contracts: [FRONTEND_API_CONTRACT.md](docs/frontend-docs/FRONTEND_API_CONTRACT.md), [FRONTEND_WEBSOCKET_CONTRACT.md](docs/frontend-docs/FRONTEND_WEBSOCKET_CONTRACT.md), [FRONTEND_INTEGRATION_MAP.md](docs/frontend-docs/FRONTEND_INTEGRATION_MAP.md)
- Docker Guide: [Docker Setup Guide.md](Docker%20Setup%20Guide.md)
- Task & Engineering Learning Logs: `docs/Tasks/` and `docs/learning/`
