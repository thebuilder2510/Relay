# TASK-001: Database and Docker Setup

**Status:** Not started  
**Task type:** Phase 1 implementation  
**Learning record:** `docs/learning/TASK_001.md`

## Objective

Establish the local infrastructure foundation: PostgreSQL, Redis, Docker Compose networking and persistent storage, environment configuration, dependency health checks, and the reusable one-shot database migration runner.

## Hard dependencies

- None. This is the first implementation task.

## Requirements and scope

1. Create Docker Compose services for PostgreSQL and Redis.
2. Add a minimal backend placeholder/container only if needed to verify Compose networking. It must not contain Express routes, feature modules, or pretend that the application backend is implemented. TASK-003 owns the real Express backend.
3. Use a named Docker volume for PostgreSQL data. Do not store database state only in the container writable layer.
4. Externalize runtime configuration. Commit a safe `.env.example`; do not commit real credentials or secrets.
5. Add PostgreSQL and Redis health checks. If a placeholder backend is included, make it wait for healthy dependencies and perform only a bounded one-shot connectivity check.
6. Establish the migration-runner infrastructure that TASK-002 will use:
   - A dedicated migration command/service, separate from normal backend startup.
   - A migration tracking table (for example, `schema_migrations`) created/managed by the runner.
   - A PostgreSQL advisory lock so concurrent runner invocations cannot apply migrations simultaneously.
   - Ordered migration discovery and execution, with each successful migration recorded.
   - Transactional application of a migration where the migration's SQL operations support transactions.
   - A non-zero exit on migration failure, with the lock released and the failure logged safely.
   - The runner must treat an empty migrations directory as zero pending application migrations and exit successfully.
7. Add a one-shot Compose migration service. The normal backend must not run migrations implicitly on every startup. Configure backend startup dependency on successful completion of the migration service when the real backend is added.
8. Document startup, shutdown, logs, shell access, database access, and persistence behavior.

## Acceptance criteria

- [ ] `docker compose config` validates the Compose configuration.
- [ ] PostgreSQL and Redis become healthy.
- [ ] Compose service-name networking can reach PostgreSQL and Redis.
- [ ] PostgreSQL data survives container recreation.
- [ ] Environment values are externalized and `.env.example` contains placeholders, not secrets.
- [ ] The migration runner obtains/releases its advisory lock and records migration history.
- [ ] The runner succeeds when there are zero pending application migrations.
- [ ] A migration failure produces a non-zero exit and is not recorded as successfully applied.
- [ ] The migration runner is a one-shot operation, not part of every backend process start.

## Plan-first gate

Before changing code, the agent must:

1. Inspect the approved specifications and current repository state.
2. Confirm this task agrees with those specifications.
3. Present concrete acceptance criteria and an implementation plan.
4. Identify expected files, infrastructure/database effects, and risks.
5. Wait for explicit developer approval before implementation.

If repository state or approved specifications contradict this task, do not guess or silently modify specifications. Explain the conflict and propose the smallest correction.

## Mandatory Phase 1 verification

Keep verification minimal and derived from this task's acceptance criteria:

- Validate Compose configuration and start PostgreSQL/Redis.
- Verify PostgreSQL/Redis health and service-name connectivity.
- Verify PostgreSQL persistence across container recreation.
- Run the migration runner against an empty migrations directory and confirm successful exit.
- Verify a deliberately failing test migration is not recorded as applied, if this can be tested safely without leaving persistent test data.
- `npm run smoke`: **Not available yet**. The cumulative smoke script is introduced in TASK-003. Do not invoke a command that does not exist.
- Record exact commands and actual results in `docs/learning/TASK_001.md`.
- Do not add a separate persistent smoke script or comprehensive automated test suite.

The only cumulative smoke entry point is `npm run smoke`, backed by `scripts/smoke.js`, introduced in TASK-003 and extended by later tasks when stable behavior is added.

## Explicit exclusions

- Do not create application tables, enums, indexes, or application schema migrations. Those belong to TASK-002.
- Do not implement Express routes or application modules.
- Do not run migrations automatically inside the backend application process.
- Do not add production deployment, CI/CD, or observability infrastructure in this task.

## Definition of done

- [ ] Implementation matches approved specifications.
- [ ] Acceptance criteria are verified with actual commands/results.
- [ ] Cumulative smoke: **Not available yet** because `scripts/smoke.js` is introduced in TASK-003.
- [ ] Diff is reviewed for unrelated changes and scope expansion.
- [ ] `docs/learning/TASK_001.md` records actual implementation and verification.
- [ ] Limitations, skipped checks, and unresolved issues are reported honestly.
- [ ] Developer reviews and explicitly accepts the task.

The agent may report the task as ready for developer review. Only the developer can mark it accepted.
