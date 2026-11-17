# TASK-INFRA-001: Local Full-Stack Docker Application Containerization Learning Record

## 1. Task Outcome
- **Goal:** Transition Relay V1 from a hybrid local setup (containerized PostgreSQL/Redis + host-running Node.js backend) to a unified local full-stack Docker Compose environment running PostgreSQL 16 Alpine, Redis 7 Alpine, the advisory-locked migration runner, and the Relay Express.js HTTP / WebSocket backend under non-root Alpine execution, while preserving the existing database volume and data integrity.
- **Final Status:** Completed and fully verified against Phase 1 criteria.
- **Related Specifications:** `PROJECT_SPEC.md`, `ARCHITECTURE.md`, `DATABASE.md`, `API_SPEC.md`, `WEBSOCKET_SPEC.md`, `TEST.md`, `LOOP_WORKFLOW.md`, `Tasks/TASK_INFRA_001_DOCKER_APPLICATION_CONTAINERIZATION.md`.

---

## 2. Concepts Learned

### Concept 1: Docker Compose Project Identity & Volume Resolution
- **Explanation in my own words:** Docker Compose prefixes logical volume declarations (`postgres_data`) with the project name to create the physical volume name (`<project>_<volume>`). If the project name is omitted from `docker-compose.yml`, Compose infers it from the current directory name. By explicitly defining `name: messageapp`, the physical volume name is deterministically bound to `messageapp_postgres_data`, ensuring existing volume data is reused and never replaced by an empty volume.
- **Where Relay uses it:** Top-level `name: messageapp` in `docker-compose.yml` and volume declaration `volumes: postgres_data:`.
- **Why this approach was chosen:** Eliminates directory-name dependency and ensures that running `docker compose` across different shells, tooling, or directories always mounts the existing development data.
- **Important trade-offs or alternatives:** Explicitly declaring `external: true` on the volume. However, top-level `name: messageapp` is cleaner because Compose manages both creation and reuse natively while preserving standard Compose semantics.

### Concept 2: Non-Root Execution in Alpine Linux
- **Explanation in my own words:** Running application containers as an unprivileged user (UID/GID 1000) rather than `root` (UID 0) limits the blast radius of container escapes and conforms to container security best practices.
- **Where Relay uses it:** `USER node` in `backend/Dockerfile` with `chown -R node:node /app` and `COPY --chown=node:node`.
- **Why this approach was chosen:** Standard Alpine Node.js images bundle user `node`. Ensuring `/app` is owned by `node:node` allows `npm ci --omit=dev` and application execution to run without elevated privileges.
- **Important trade-offs or alternatives:** Running as root. Running as root is a major security vulnerability in containerized architectures.

### Concept 3: Native Prebuilt Binaries on Alpine (`musl` libc)
- **Explanation in my own words:** Alpine Linux uses `musl` libc instead of `glibc`. Native C++ addons (such as `argon2` via `node-gyp-build`) must have prebuilt binaries compiled against `musl` or require build tools (`python3`, `make`, `g++`) to compile from source.
- **Where Relay uses it:** `argon2@0.41.1` in `backend/Dockerfile`.
- **Why this approach was chosen:** `argon2@0.41.1` includes precompiled `node.napi.musl.node` binaries in its npm package. Testing proved it installs and hashes cleanly on `node:22-alpine` in 4 seconds without adding bulky build dependencies to the final image.

### Concept 4: Plain-Text SQL Backup vs Binary Stream Transfer
- **Explanation in my own words:** `pg_dump` with default options generates a plain-text SQL script (`.sql`). Redirecting stdout over PowerShell pipes (`docker exec ... > backup.sql`) converts UTF-8 output into UTF-16 LE with null bytes, corrupting SQL dumps. Writing to an internal container file and copying via `docker cp` preserves binary stream integrity across OS boundaries.
- **Where Relay uses it:** In the pre-implementation backup procedure (`docker exec relay_postgres pg_dump ... -f /tmp/backup.sql` followed by `docker cp`).
- **Why this approach was chosen:** Guarantees 100% byte-accurate SQL dump extraction without PowerShell encoding interference.

---

## 3. Architecture and Execution Flow

- **Entry Point:** `docker-compose.yml` (`docker compose up -d`).
- **Container Network & Port Topology:**
  - Bridge network: `messageapp_default`.
  - `relay_postgres`: Internal port `postgres:5432`; published to host `5433:5432`.
  - `relay_redis`: Internal port `redis:6379`; published to host `6379:6379`.
  - `relay_migration`: One-shot runner; depends on `postgres (service_healthy)`. Applies pending migrations and exits with code 0.
  - `relay_backend`: HTTP/WebSocket API; depends on `postgres (service_healthy)`, `redis (service_healthy)`, and `migration (service_completed_successfully)`. Published to host `3000:3000`.
- **Healthcheck Cascade:**
  - `postgres`: `pg_isready -U ${POSTGRES_USER:-postgres} -d ${POSTGRES_DB:-relay}`
  - `redis`: `redis-cli ping`
  - `backend`: `node -e fetch('http://127.0.0.1:3000/health/ready')`
- **Request / Data Flow:**
  - Client requests arrive at host port `3000`, forwarded to `relay_backend:3000`.
  - Backend queries `postgres:5432` via `pg` connection pool.
  - Backend Pub/Sub and presence leases communicate with `redis:6379` via `ioredis`.
  - Database state is persisted to Docker volume `messageapp_postgres_data`.

---

## 4. Implementation Decisions

| Decision | Reason | Alternatives Considered | Consequence |
|---|---|---|---|
| Explicit `name: messageapp` in Compose | Guarantees deterministic volume resolution to `messageapp_postgres_data`. | Relying on working directory name or `external: true`. | Existing database volume is strictly preserved across all invocation methods. |
| Non-root `USER node` in Dockerfile | Least-privilege container execution security. | Running default `root` user. | Container processes execute as UID 1000 with ownership limited to `/app`. |
| Single-stage Dockerfile | Reusable single image for both backend API (`CMD node src/index.js`) and migrations (`command: node database/migrate.js`). | Multi-stage build or separate migration image. | Simpler maintenance, single image artifact (`relay-backend:latest`), rapid builds. |
| Fixed port `3000:3000` | Eliminates host environment variable drift from `$env:PORT`. | Dynamic port mapping `${PORT:-3000}:3000`. | External host port is predictable; verification targets `http://127.0.0.1:3000`. |
| Remove `"relay": "file:.."` | Unused self-referential dependency broke clean `npm ci --omit=dev` inside Docker. | Copying parent workspace into container build context. | Clean, fast, reproducible `npm ci` builds in 4.4 seconds. |
| Sanitized preflight credential checking | Prevents leaking secrets to terminal output or logs if Compose fails. | Printing raw `docker compose config` output. | Preflight enforces credentials and regex safely with zero secret disclosure. |

---

## 5. Debugging Journal

- **Issue 1: PowerShell string interpolation breaking inline Node.js scripts.**
  - *Symptom:* `SyntaxError: Invalid or unexpected token` when running `node -e` with double-quotes inside PowerShell.
  - *Root Cause:* PowerShell treats `\"` as an escape for string delimiters, stripping quotes before passing arguments to Node.js.
  - *Fix:* Used base64 encoding (`[Convert]::ToBase64String`) or single-quoted verbatim here-strings (`@' ... '@`) to pass multi-line JavaScript scripts cleanly into Docker containers.
- **Issue 2: Null-valued expression when parsing empty SQL output in PowerShell.**
  - *Symptom:* `InvokeMethodOnNull` runtime exception when calling `.Trim()` on `docker exec ...` output.
  - *Root Cause:* When a `SELECT` query returns 0 rows (e.g., checking if `relay_val_temp` exists), PowerShell receives `$null`. Calling `.Trim()` directly on `$null` throws an exception.
  - *Fix:* Added null-safe ternary evaluation: `$tempExists = if ($tempQuery) { $tempQuery.Trim() } else { "" }`.
- **Issue 3: Unused `"relay": "file:.."` in `package.json`.**
  - *Symptom:* `npm ci` failed in container build context because parent folder `..` was excluded by `.dockerignore`.
  - *Root Cause:* Legacy dependency inadvertently added during earlier task.
  - *Fix:* Removed from `backend/package.json` and synchronized `package-lock.json` with `npm install`.

---

## 6. Verification Evidence Summary

- **Preflight Check:** `PREFLIGHT_PASSED: Effective Compose credentials match existing cluster (User: postgres, DB: relay, Password: [MATCHED]). Project identity 'messageapp', volume 'messageapp_postgres_data', and port '3000:3000' verified.`
- **Safe Backup Artifact:** `C:\Users\HP\Downloads\Message app\backup_pre_task_infra_001.sql` (11,340 bytes). Verified against `relay_val_temp` with 6 migrations and `User 1` record; temporary database cleanly dropped.
- **Built Image:** `relay-backend:latest`, non-root user `node`.
- **Container States:**
  - `relay_postgres`: Up 3 hours (healthy)
  - `relay_redis`: Up 3 hours (healthy)
  - `relay_migration`: Exited (0)
  - `relay_backend`: Up (healthy)
- **HTTP Health Endpoints:**
  - `GET http://127.0.0.1:3000/health/live` $\rightarrow$ HTTP 200 `{"status":"ok"}`
  - `GET http://127.0.0.1:3000/health/ready` $\rightarrow$ HTTP 200 `{"status":"ready"}`
- **Database Persistence:** `User 1` (`+14155556789`) verified intact in `relay` database with original timestamp `2026-11-04 10:18:58.014485+00`.
- **Negative Authentication Protections:**
  - `POST http://127.0.0.1:3000/api/v1/auth/signin` with invalid password $\rightarrow$ HTTP 401 `{"error":{"code":"UNAUTHENTICATED","message":"Invalid phone number or password"}}`.
  - WebSocket connection without cookie $\rightarrow$ HTTP 401 Unauthorized before upgrade.
  - WebSocket connection with `?token=...` $\rightarrow$ HTTP 401 Unauthorized before upgrade.
- **Cumulative Smoke Suite:** `npm run smoke` in `backend` passed all 20 sections with exit code 0.

---

## 7. Final Reflection
TASK-INFRA-001 unified the entire Relay V1 backend into Docker Compose without compromising on security, database integrity, or performance. Containerizing the application under non-root Alpine execution, locking the Compose project identity to preserve existing persistent volumes, and introducing automated healthcheck dependency chains establishes a robust and repeatable local development environment for the Relay project.
