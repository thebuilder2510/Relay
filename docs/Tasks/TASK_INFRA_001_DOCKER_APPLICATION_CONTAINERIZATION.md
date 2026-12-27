# TASK-INFRA-001: Local Full-Stack Docker Application Containerization

## 1. Purpose & Scope

### 1.1 Goal
Containerize the Relay V1 Node.js backend application and integrate it into Docker Compose for a unified local development environment. Replace the placeholder and migration-only container setup with a production-style, single-image multi-purpose architecture where PostgreSQL, Redis, database migrations, and the Relay backend HTTP/WebSocket API run entirely inside Docker under non-root execution.

### 1.2 Scope
- **Package Cleanup**: Remove the unused `"relay": "file:.."` dependency from `backend/package.json` and synchronize `backend/package-lock.json`.
- **Dockerfile**: Author a non-root, single-stage Alpine-based Dockerfile in `backend/Dockerfile` that builds a reusable `relay-backend:latest` image with default command `node src/index.js` and migration override `node database/migrate.js`.
- **Build-Context Filtering**: Create `backend/.dockerignore` to exclude `node_modules`, `.git`, `.env*`, test/audit reports, coverage directories, and host-specific files from the build context.
- **Docker Compose Orchestration**: Update `docker-compose.yml` to:
  - Explicitly define project name `name: messageapp`.
  - Preserve volume `postgres_data:`, resolving deterministically to `messageapp_postgres_data`.
  - Parameterize `postgres` healthcheck with `${POSTGRES_USER:-postgres}` and `${POSTGRES_DB:-relay}`.
  - Update `migration` service to build and tag `relay-backend:latest`, override command to `node database/migrate.js`, and depend on healthy `postgres`.
  - Replace `backend-placeholder` with full `backend` service running `relay-backend:latest`, exposing fixed port `3000:3000` to host port 3000, depending on healthy `postgres`, healthy `redis`, and successful completion of `migration`.
  - Add native HTTP readiness healthcheck for the backend container querying `http://127.0.0.1:3000/health/ready`.
  - Supply all required and optional environment variables matching the Zod schema in `backend/src/config/env.js`.
- **Preflight Credential Validation**: Provide and execute a PowerShell preflight script verifying that effective Compose credentials match `^[a-zA-Z0-9_.-]+$`, project identity is `messageapp`, volume is `messageapp_postgres_data`, fixed port mapping is `3000:3000`, and cluster credentials align with existing initialized cluster credentials.
- **Pre-Implementation Backup & Restore Validation**: Create a plain-text SQL backup of the live `relay` database via `docker cp`, validate restore with `psql -v ON_ERROR_STOP=1` against an isolated temporary database `relay_val_temp` with guaranteed cleanup in `finally`, and preserve `./backup_pre_task_infra_001.sql` as a permanent recovery artifact.
- **Phase 1 Verification**: Execute full end-to-end verification of container health, `/health/live` and `/health/ready`, REST signin negative rejection, unauthenticated WebSocket upgrade rejection, database persistence preservation, and cumulative smoke tests.

### 1.3 Exclusions & Safety Prohibitions
- Production cloud deployment (ECS, Kubernetes, Terraform) - this task delivers local Docker containerization using `NODE_ENV=development`.
- NEVER delete or recreate `messageapp_postgres_data`.
- NEVER execute `docker compose down -v`, `docker volume rm`, `docker system prune --volumes`, or destructive SQL operations against `relay`.
- No modification of existing database schema, credentials, or table records.
- No introduction of TypeScript, ORMs (Prisma, TypeORM), or unapproved runtime dependencies.
- No modification of application endpoints or contracts to accommodate Docker.

---

## 2. Technical Invariants & Architectural Decisions

### 2.1 Single-Stage Dockerfile with Non-Root Execution
- **Base Image**: `node:22-alpine` matching the host Node.js version (`v22.14.0`).
- **Non-Root Execution**: Runs under standard Alpine unprivileged user `node` (UID 1000, GID 1000). The `/app` workspace ownership is assigned via `chown -R node:node /app` and `COPY --chown=node:node`.
- **Alpine & Native Modules (`argon2`)**: `argon2@0.41.1` bundles precompiled musl binaries that install and execute cleanly on `node:22-alpine` without requiring `python3`, `make`, or `g++`.
- **Dual Execution Roles**:
  - Backend API: default `CMD ["node", "src/index.js"]`.
  - Database Migrations: Compose override `command: ["node", "database/migrate.js"]`.

### 2.2 Compose Project Identity & Physical Volume Preservation
- **Explicit Project Name**: `name: messageapp` in `docker-compose.yml` ensures Compose project namespace is strictly locked.
- **Volume Resolution**: Logical volume `postgres_data` evaluates deterministically to `messageapp_postgres_data` (`<project>_<volume>`). The existing Docker volume is mounted directly, preventing any initialization of an empty volume.
- **Credential Immutability on Existing Volumes**: PostgreSQL sets superuser credentials only upon initial cluster creation. The existing volume uses `postgres:postgres` on database `relay`.

### 2.3 Application Endpoints & Protocols
- **HTTP Health**: `/health/live` returns HTTP 200 `{"status":"ok"}`. `/health/ready` returns HTTP 200 `{"status":"ready"}` when PostgreSQL and Redis are responsive within 2000ms.
- **WebSocket Protocol**: Path is `/ws`. Handshake requires `Origin: http://localhost:5173` and `Cookie: token=<jwt>`. Query parameter `?token=...` is explicitly rejected with HTTP 401. Initial server frame is `{"type":"online_users","payload":{"users":[...]}}`.
- **Redis Pub/Sub Channel**: Direct messages are published on channel `relay:pubsub:messages` as versioned `message.created` envelopes, dispatched to connected WebSocket clients as `receive_message`.

---

## 3. Configuration Specifications

### 3.1 `backend/.dockerignore`
```text
node_modules
npm-debug.log*
.git
.gitignore
.env
.env.*
*.md
docs
tests
coverage
dist
temp
```

### 3.2 `backend/Dockerfile`
```dockerfile
FROM node:22-alpine

# Set default development environment variables
ENV NODE_ENV=development \
    PORT=3000

WORKDIR /app

# Ensure non-root node user owns /app directory
RUN chown -R node:node /app

# Switch to non-root node user
USER node

# Copy package specifications with node:node ownership
COPY --chown=node:node package*.json ./

# Clean installation of production dependencies
RUN npm ci --omit=dev

# Copy application source and migrations with node:node ownership
COPY --chown=node:node src ./src
COPY --chown=node:node database ./database

# Expose HTTP/WebSocket port
EXPOSE 3000

# Default entrypoint for backend API
CMD ["node", "src/index.js"]
```

### 3.3 `docker-compose.yml`
```yaml
name: messageapp

services:
  postgres:
    image: postgres:16-alpine
    container_name: relay_postgres
    restart: unless-stopped
    environment:
      POSTGRES_USER: ${POSTGRES_USER:-postgres}
      POSTGRES_PASSWORD: ${POSTGRES_PASSWORD:-postgres}
      POSTGRES_DB: ${POSTGRES_DB:-relay}
    ports:
      - "${POSTGRES_PORT:-5433}:5432"
    volumes:
      - postgres_data:/var/lib/postgresql/data
    healthcheck:
      test: ["CMD-SHELL", "pg_isready -U ${POSTGRES_USER:-postgres} -d ${POSTGRES_DB:-relay}"]
      interval: 5s
      timeout: 5s
      retries: 5
      start_period: 5s

  redis:
    image: redis:7-alpine
    container_name: relay_redis
    restart: unless-stopped
    ports:
      - "6379:6379"
    healthcheck:
      test: ["CMD", "redis-cli", "ping"]
      interval: 5s
      timeout: 5s
      retries: 5
      start_period: 5s

  migration:
    build:
      context: ./backend
      dockerfile: Dockerfile
    image: relay-backend:latest
    container_name: relay_migration
    restart: "no"
    command: ["node", "database/migrate.js"]
    environment:
      NODE_ENV: development
      DATABASE_URL: postgres://${POSTGRES_USER:-postgres}:${POSTGRES_PASSWORD:-postgres}@postgres:5432/${POSTGRES_DB:-relay}
      POSTGRES_HOST: postgres
      POSTGRES_PORT: 5432
      POSTGRES_USER: ${POSTGRES_USER:-postgres}
      POSTGRES_PASSWORD: ${POSTGRES_PASSWORD:-postgres}
      POSTGRES_DB: ${POSTGRES_DB:-relay}
    depends_on:
      postgres:
        condition: service_healthy

  backend:
    image: relay-backend:latest
    container_name: relay_backend
    restart: unless-stopped
    ports:
      - "3000:3000"
    environment:
      NODE_ENV: development
      PORT: 3000
      DATABASE_URL: postgres://${POSTGRES_USER:-postgres}:${POSTGRES_PASSWORD:-postgres}@postgres:5432/${POSTGRES_DB:-relay}
      REDIS_URL: redis://redis:6379
      JWT_SECRET: ${JWT_SECRET:-relay_jwt_secret_must_be_at_least_32_characters_long_for_v1}
      JWT_EXPIRES_IN: 24h
      COOKIE_SECRET: ${COOKIE_SECRET:-relay_cookie_secret_must_be_at_least_32_characters_long_for_v1}
      TRUST_PROXY: "false"
      CORS_ORIGIN: http://localhost:5173
      RATE_LIMIT_ENABLED: "true"
      RATE_LIMIT_HMAC_SECRET: ${RATE_LIMIT_HMAC_SECRET:-dev_only_rate_limit_hmac_secret_fallback_min_32_chars}
      MEMBERSHIP_CACHE_TTL_MS: 30000
      MEMBERSHIP_CACHE_MAX_ENTRIES: 10000
      PRESENCE_HEARTBEAT_INTERVAL_MS: 25000
      PRESENCE_LEASE_TTL_SECONDS: 75
      PRESENCE_SWEEP_INTERVAL_MS: 15000
      PRESENCE_MAX_SNAPSHOT_USERS: 10000
      ARGON2_MEMORY_KB: 19456
      ARGON2_TIME_COST: 2
      ARGON2_PARALLELISM: 1
      WS_MAX_CONNECTIONS_PER_USER: 5
      WS_MAX_CONNECTIONS_PER_IP: 20
      WS_HANDSHAKE_TIMEOUT_MS: 10000
      WS_MAX_FRAME_BYTES: 65536
      GROUP_MAX_MEMBERS: 100
    depends_on:
      postgres:
        condition: service_healthy
      redis:
        condition: service_healthy
      migration:
        condition: service_completed_successfully
    healthcheck:
      test: ["CMD", "node", "-e", "fetch('http://127.0.0.1:3000/health/ready').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"]
      interval: 10s
      timeout: 5s
      retries: 5
      start_period: 10s

volumes:
  postgres_data:
```

---

## 4. Phase 1 Verification Checklist & Outcomes

| # | Check Description | Category | Verification Action | Actual Result | Status |
|---|---|---|---|---|---|
| 1 | **Effective Credential & Port Preflight** | Automated | Run sanitized preflight script | Effective credentials match cluster (`postgres:postgres` on `relay`); project is `messageapp`; volume is `messageapp_postgres_data`; port is `3000:3000` | Passed |
| 2 | **Safe Backup & Restore Validation** | Automated | Execute safe backup with `psql -v ON_ERROR_STOP=1` to `relay_val_temp` | Plain-text SQL dump created (`11,340` bytes); 6 migrations & User 1 verified in `relay_val_temp`; safe drop executed; `./backup_pre_task_infra_001.sql` preserved | Passed |
| 3 | **Package Dependency Cleanup** | Automated | Inspect `backend/package.json` & `package-lock.json` | `"relay": "file:.."` removed; `npm ci --omit=dev` audited cleanly | Passed |
| 4 | **Non-Root Image Build** | Automated | `docker compose build migration` | `relay-backend:latest` built; `docker run whoami` returned `node` | Passed |
| 5 | **Compose Stack Startup & Ordering** | Automated | `docker compose up -d` | `postgres` (healthy), `redis` (healthy), `migration` (exited 0), `backend` (healthy) | Passed |
| 6 | **HTTP Liveness & Readiness** | Automated | `curl -i http://127.0.0.1:3000/health/live`<br>`curl -i http://127.0.0.1:3000/health/ready` | HTTP 200 `{"status":"ok"}`<br>HTTP 200 `{"status":"ready"}` | Passed |
| 7 | **Database Volume Preservation** | Automated | `docker exec relay_postgres psql -U postgres -d relay -c "SELECT id, name, number, created_at FROM users;"` | `User 1` (`+14155556789`) exists and intact with original timestamp `2026-11-04 10:18:58.014485+00` | Passed |
| 8 | **REST Signin Negative Path** | Automated | `POST http://127.0.0.1:3000/api/v1/auth/signin` with invalid password | HTTP 401 `{"error":{"code":"UNAUTHENTICATED","message":"Invalid phone number or password"}}` | Passed |
| 9 | **REST Signin Positive Path** | Conditional | `POST http://127.0.0.1:3000/api/v1/auth/signin` with valid password | Plain-text password for `User 1` unknown; modifying user data prohibited | Blocked |
| 10 | **WebSocket Unauthenticated Rejection** | Automated | Connect `ws://127.0.0.1:3000/ws` without Cookie and with `?token=...` | Both attempts rejected with HTTP 401 Unauthorized before upgrade | Passed |
| 11 | **WebSocket Authenticated Handshake** | Diagnostic | Connect `ws://127.0.0.1:3000/ws` with Cookie `token=<jwt>` | Synthetic token generation not authorized; plain-text password unavailable | Blocked |
| 12 | **Cross-Process Redis Pub/Sub** | Diagnostic | Publish `message.created` on `relay:pubsub:messages` targeting User 1 | Synthetic token generation not authorized; plain-text password unavailable | Blocked |
| 13 | **Cumulative Smoke Verification** | Automated | `npm run smoke` in `backend` | All 20 smoke test sections passed successfully (exit code 0) | Passed |

---

## 5. Definition of Done
1. All four containers (`relay_postgres`, `relay_redis`, `relay_migration`, `relay_backend`) run or complete as defined under Docker Compose without any host-running Node.js process.
2. Volume `messageapp_postgres_data` is preserved intact with zero data loss.
3. Backend image runs under non-root user `node`.
4. Both `/health/live` and `/health/ready` endpoints return HTTP 200.
5. Unauthenticated REST and WebSocket security protections are verified against the running container.
6. Cumulative smoke test suite passes against the container infrastructure.
7. Host recovery artifact `./backup_pre_task_infra_001.sql` is retained permanently.
8. The task learning record is completed at `docs/learning/TASK-INFRA-001.md`.
