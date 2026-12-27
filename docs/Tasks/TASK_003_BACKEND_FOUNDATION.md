# TASK-003: Backend Foundation

**Status:** Not started  
**Task type:** Phase 1 implementation  
**Learning record:** `docs/learning/TASK_003.md`

## Objective

Create the Express modular-monolith foundation, shared infrastructure, operational endpoints, reusable security middleware, and the single cumulative smoke-test entry point.

## Hard dependencies

- TASK-001: Docker, PostgreSQL, Redis, and migration-runner infrastructure.
- TASK-002: approved PostgreSQL schema and migrations.

## Requirements and scope

1. Set up JavaScript ES modules and the approved modular-monolith module structure. Do not introduce TypeScript or an ORM.
2. Configure Express, Pino, Zod, Helmet, CORS, cookie-parser, Swagger/OpenAPI, and centralized error handling.
3. Add validated environment configuration and PostgreSQL (`pg`) and Redis clients. Keep secrets out of source control and logs.
4. Implement reusable Origin validation and CSRF-protection primitives according to `API_SPEC.md` and the approved cookie/deployment profile. State-changing cookie-authenticated requests must validate an allowed Origin. Do not globally bypass these protections in tests.
5. Implement reusable Redis-backed `rateLimiter.js` infrastructure. Implement the generic primitive only; feature modules apply their own approved policies:
   - TASK-005: signup and signin limits, plus general authenticated HTTP mutation limits on signout.
   - TASK-008: WebSocket handshake-attempt limits and simultaneous connection caps.
   - TASK-009: direct-message send limit.
   - TASK-011: authenticated HTTP mutation limits on group mutations.
   - TASK-012: group-message send limit, using the same approved message-send policy.
   - TASK-013: typing-event limit.
   All numeric policies are already finalized in `API_SPEC.md` and `ARCHITECTURE.md`. Do not invent or change thresholds. The reusable limiter must support independent dimensions, shared Redis state, retry hints, and fail-closed behavior when Redis is unavailable.
6. Use the finalized policies as follows:
   - Signup: 5 requests per IP and independently 5 per normalized E.164 identifier per 900 seconds.
   - Signin: 10 attempts per IP and independently 10 per normalized E.164 identifier per 900 seconds.
   - Authenticated state-changing HTTP methods: 60 per authenticated user and independently 120 per IP per 60 seconds. Signup/signin are excluded from this general policy; signout is included when authenticated.
   - WebSocket handshake attempts: 10 per user and 30 per IP per 60 seconds.
   - Direct/group message sends: 30 per user per 60 seconds.
   - Typing: 5 per user/target-or-group per second.
7. Implement `GET /health/live` and `GET /health/ready` with the approved dependency policy. Liveness reports process status; readiness checks required PostgreSQL and Redis dependencies with bounded timeouts and does not leak internal details.
8. Implement graceful shutdown for HTTP, PostgreSQL, and Redis. Keep the design extensible for the WebSocket gateway introduced later.
9. Create exactly one cumulative smoke entry point: `scripts/smoke.js` and `npm run smoke`. Initially check health/readiness and dependency connectivity. Later tasks extend this same script; do not create parallel smoke runners.
10. Add structured request logging and the OpenAPI documentation bootstrap. Never log secrets, passwords, JWTs, or message bodies.
11. Keep the migration runner separate from backend startup. Compose may order the backend after successful one-shot migration completion, but the backend process must not run migrations itself.

## Approved dependency-failure behavior

- PostgreSQL unavailable: readiness is false; operations requiring persistence fail safely.
- Redis unavailable: readiness is false. Shared rate limiting fails closed with `503 DEPENDENCY_UNAVAILABLE`; new WebSocket connections are rejected later by the gateway. Do not silently fall back to process-local rate-limit state.
- PostgreSQL-only HTTP reads may continue while Redis is unavailable if PostgreSQL and the process are healthy.

## Acceptance criteria

- [ ] Backend starts with validated configuration.
- [ ] Liveness and readiness endpoints behave as specified.
- [ ] Origin/CSRF primitives are implemented without globally disabling protection.
- [ ] Reusable Redis-backed rate-limiter primitive is available and fails closed on Redis failure.
- [ ] Rate-limit policies are read from finalized configuration/specification values, not invented thresholds.
- [ ] Centralized errors and structured request logging work.
- [ ] Graceful shutdown closes initialized resources.
- [ ] `npm run smoke` runs the initial health/readiness checks.
- [ ] OpenAPI documentation is reachable.
- [ ] Backend startup does not implicitly execute database migrations.

## Plan-first gate

Before changing code, the agent must:

1. Inspect the approved specifications and current repository state.
2. Confirm this task agrees with those specifications.
3. Present concrete acceptance criteria and an implementation plan.
4. Identify expected files, API/database/WebSocket effects, and risks.
5. Wait for explicit developer approval before implementation.

If repository state or approved specifications contradict this task, do not guess or silently modify specifications. Explain the conflict and propose the smallest correction.

## Mandatory Phase 1 verification

Keep verification minimal and derived from this task's acceptance criteria:

- Run relevant syntax/import/startup checks.
- Verify the primary health and readiness paths.
- Verify Origin middleware allows a configured origin and rejects an untrusted origin.
- Verify the rate-limiter primitive uses Redis and returns the approved dependency-unavailable behavior when Redis is unavailable.
- Run `npm run smoke`.
- Run infrastructure checks only when infrastructure changes.
- Record exact commands and actual results in `docs/learning/TASK_003.md`.
- Do not add a separate persistent smoke script or comprehensive automated test suite.

The only cumulative smoke entry point is `npm run smoke`, backed by `scripts/smoke.js`. Extend it when this task or a later task introduces stable behavior worth checking.

## Explicit exclusions

- Health endpoints are mandatory, not optional.
- Do not create a second smoke runner.
- Do not defer Origin/CSRF middleware primitives.
- Do not implement feature-specific auth, messaging, group, presence, or typing endpoints here.
- Do not add unapproved rate-limit thresholds or local-only fallback behavior.

## Definition of done

- [ ] Implementation matches approved specifications.
- [ ] Acceptance criteria are verified with actual commands/results.
- [ ] Existing cumulative smoke checks pass.
- [ ] Diff is reviewed for unrelated changes and scope expansion.
- [ ] `docs/learning/TASK_003.md` records actual implementation and verification.
- [ ] Limitations, skipped checks, and unresolved issues are reported honestly.
- [ ] Developer reviews and explicitly accepts the task.

The agent may report the task as ready for developer review. Only the developer can mark it accepted.
