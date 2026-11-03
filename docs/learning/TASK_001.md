# TASK-001: Database and Docker Setup Learning Record

## 1. Task outcome
- **Goal:** Establish local infrastructure for PostgreSQL 16 and Redis 7, persistent volume management, health checks, environment configuration, and the one-shot advisory-locked database migration runner.
- **Final status:** Passed verification
- **Related specifications:** `PROJECT_SPEC.md`, `ARCHITECTURE.md` (Sections 2 & 3), `DATABASE.md` (Section 7), `TEST.md`.

## 2. Concepts learned

### Concept 1: PostgreSQL Advisory Locks
- **Explanation in my own words:** Application-level locks provided by PostgreSQL (`pg_advisory_lock` / `pg_advisory_unlock`) that operate independently of table schemas or rows. They use a 64-bit integer identifier.
- **Where Relay uses it:** In `backend/database/migrate.js` to serialize migration runs across multiple processes or container replicas using lock ID `847291847`.
- **Why this approach was chosen:** When multiple API instances or runners start, concurrent migrations can result in race conditions, partial table definitions, or deadlocks. Advisory locks ensure strictly one process discovers and applies migrations at a time.
- **Important trade-offs or alternatives:** Table-level locking or distributed Redis locks. PostgreSQL advisory locks are superior here because they are native to the database being modified, have zero dependency on Redis, and session locks are automatically released by the engine if the runner crashes and drops its TCP connection.

### Concept 2: One-Shot Migration Service Pattern
- **Explanation in my own words:** Isolating schema migrations into an independent CLI command and Docker service rather than executing them inside the server's HTTP/WebSocket application startup code.
- **Where Relay uses it:** In `docker-compose.yml` (`migration` service) and `backend/database/migrate.js` (`npm run migrate`).
- **Why this approach was chosen:** Ensures API backend containers only boot when migrations have completed successfully (`condition: service_completed_successfully`), preventing web workers from handling requests against incomplete schemas or duplicating migration queries on scale-out.
- **Important trade-offs or alternatives:** Running migrations on server boot. Server boot migrations fail when scaling to multiple instances and make container startup fragile.

### Concept 3: Named Volume Persistence
- **Explanation in my own words:** Docker volumes (`postgres_data`) managed on the host filesystem independently of the container lifecycle.
- **Where Relay uses it:** Mapped to `/var/lib/postgresql/data` in `docker-compose.yml`.
- **Why this approach was chosen:** PostgreSQL is the durable source of truth in Relay V1. Containers are ephemeral and can be recreated or upgraded; named volumes guarantee data survives `docker compose down` and container replacement.
- **Important trade-offs or alternatives:** Host bind mounts (`./data:/var/lib/postgresql/data`). Named volumes avoid Windows/Linux permission and file locking issues while providing complete persistence.

### Concept 4: Healthcheck Probes vs Process State
- **Explanation in my own words:** Checking that a service is actually ready to respond to protocol commands (`pg_isready` for Postgres, `redis-cli ping` for Redis) rather than merely checking if the OS process started.
- **Where Relay uses it:** `healthcheck` blocks in `docker-compose.yml`.
- **Why this approach was chosen:** Dependent containers (migration runner and backend) would fail immediately on startup if they attempted to connect while PostgreSQL was still initializing its database cluster.
- **Important trade-offs or alternatives:** Fixed delay sleep loops in scripts. Healthchecks are deterministic, fast, and react immediately upon readiness.

## 3. Architecture and execution flow
- **Entry point:** `docker-compose.yml` or CLI `node backend/database/migrate.js`.
- **Request/event flow:**
  1. Docker initializes bridge network `messageapp_default` and volume `postgres_data`.
  2. `postgres` and `redis` start; healthcheck probes run until both report `(healthy)`.
  3. `migration` runner container starts, acquires advisory lock `847291847`, runs DDL within a transaction, records successful migration in `schema_migrations`, unlocks, and exits code 0.
  4. Dependent services (`backend-placeholder`, and eventually `backend` in TASK-003) start only after `service_completed_successfully`.
- **Modules and their responsibilities:**
  - `docker-compose.yml`: Coordinates container lifecycles, health checks, networking, and volumes.
  - `backend/database/migrate.js`: Manages database connection, advisory locking, schema versioning, transaction boundaries, and rollback.
  - `backend/Dockerfile`: Builds the minimal Node 22 Alpine runtime for running database tasks.
- **Important invariants:**
  - Every migration file executes within an explicit database transaction (`BEGIN ... COMMIT`).
  - No migration entry is recorded in `schema_migrations` unless its entire SQL payload commits.
  - Advisory lock is always released in the `finally` block or on connection close.

## 4. Implementation decisions
| Decision | Reason | Alternatives considered | Consequence |
|---|---|---|---|
| Map host port to `5433:5432` in Compose & `.env` | Windows host had an existing local PostgreSQL service running on port 5432 with existing databases (`jobPortal`, `gyan`). | Stopping host service or altering host service configuration. | Eliminates port collisions completely while container-to-container internal traffic continues using standard port 5432. |
| Use 64-bit bigint constant `847291847` for advisory lock | Unique application identifier for Relay V1 migrations. | Random keys or table locks. | Guarantees deterministic locking without impacting other potential advisory locks in PostgreSQL. |
| ES Modules with Node.js 22 | Architectural specification requirement (`"type": "module"`). | CommonJS (`require`). | Modern ESM syntax (`import`/`export`) aligned with Relay monolith architecture. |
| One-shot Compose service with `restart: "no"` | Migrations must run once and terminate with an exit status. | Background service or in-app startup check. | Clean dependency synchronization via `service_completed_successfully`. |

## 5. Debugging journal
- **Issue 1:** Host port 5432 conflict on Docker startup.
  - *Symptom:* `Bind for 0.0.0.0:5432 failed: port is already allocated` when running `docker compose up -d postgres`.
  - *Root cause:* Two existing Docker containers (`gyan-db`, `gyan-redis`) and a Windows native PostgreSQL service (PID 6616) were occupying host port 5432.
  - *Fix:* Stopped the inactive `gyan` containers and configured host port mapping to `5433:5432` (`POSTGRES_PORT=5433`) in `.env` and `docker-compose.yml`.
  - *Verification:* `docker compose up -d postgres redis` bound cleanly to `0.0.0.0:5433->5432/tcp` and both reported `(healthy)`.

## 6. Phase 1 verification evidence
| Check | Command / Action | Expected Result | Actual Result | Status |
|---|---|---|---|---|
| Compose Config Syntax | `docker compose config` | Valid configuration output | Validated services, volumes, networks | Passed |
| PostgreSQL & Redis Startup | `docker compose up -d postgres redis` | Containers start | `relay_postgres` and `relay_redis` started | Passed |
| Dependency Health Probes | `docker compose ps` | Both services show `(healthy)` | Both show `Up (healthy)` | Passed |
| Zero Migrations Run | `node backend/database/migrate.js` | Exits 0, reports 0 pending | Exited 0, created `schema_migrations` | Passed |
| Negative Path & Rollback | Temporary `999_test_failing_migration.sql` with invalid table query | Runner exits 1, rolls back, table not created, not in `schema_migrations` | Exited 1, `_rollback_canary` was `NULL`, 0 rows in `schema_migrations` | Passed |
| Advisory Lock Verification | Query `pg_locks` before/after | Lock held during execution and 0 rows after | Lock acquired and cleanly released (0 rows) | Passed |
| Named Volume Persistence | Created `_persistence_marker` row, ran `docker compose down`, recreated container, queried marker | Marker row survives container destruction | Returned `id: 999` from recreated container | Passed |
| Container-to-Container DNS | `docker compose run --rm migration` node DNS probes | Resolves `postgres:5432` and `redis:6379` | `DNS_PG_OK` and `DNS_REDIS_OK` logged | Passed |
| One-Shot Compose Dependency | `docker compose up backend-placeholder` | Starts only after migration service exits 0 | Ran after migration and exited 0 | Passed |
| Cumulative Smoke | `npm run smoke` | Introduced in TASK-003 | Not available yet | Not available yet |

## 7. Knowledge gaps, questions, and next targets
- **Knowledge gaps:** None for the infrastructure baseline.
- **Next learning targets:** TASK-002: Approved relational schema, tables (`users`, `messages`, `groups`, `group_members`, `group_messages`), constraints, UTC microsecond timestamp conventions, and ordered migration files (`001_create_users.sql` ... `006_...`).

## 8. Final reflection
The infrastructure foundation was established cleanly and adheres to all Relay V1 specifications. Encountering the host port collision during local startup reinforced the value of externalizing host port mappings (`${POSTGRES_PORT:-5433}`) without breaking internal container DNS (`postgres:5432`). All five critical invariants—transactional DDL rollback, advisory lock synchronization, zero-migration handling, named volume persistence, and Compose service dependency ordering—were verified with reproducible evidence.
