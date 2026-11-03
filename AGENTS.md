# AGENTS.md | Relay V1

## 1. Purpose

This file defines the operating rules for AI coding agents working on Relay V1. It does not replace the project specifications, task files, or development workflow. Read those sources and follow them.

## 2. Canonical project documents

Before implementation begins, read the following documents from the repository's actual documentation location:

- `PROJECT_SPEC.md` - product scope, requirements, constraints, and approved V1 decisions.
- `ARCHITECTURE.md` - application architecture, module boundaries, runtime, and implementation conventions.
- `DATABASE.md` - schema, constraints, indexes, migrations, and query requirements.
- `API_SPEC.md` - REST routes, request/response contracts, validation, errors, and authorization.
- `WEBSOCKET_SPEC.md` - handshake, events, ACKs, connection lifecycle, Pub/Sub, presence, and delivery behaviour.
- `TEST.md` - Phase 1 task-level verification rules only.
- `LOOP_WORKFLOW.md` - required learn/understand/plan/approve/implement/verify/review/learning/accept workflow.
- The selected task file, including its dependencies, scope, acceptance criteria, and Phase 1 Verification checklist.

Do not refer to `LOOP_ENGINEERING.md`; `LOOP_WORKFLOW.md` is the canonical workflow document. Do not create duplicate copies merely to match example paths. Locate and use the actual repository paths.

For each task, reread the relevant specification sections and inspect the current implementation. Never assume a file, package, script, service, or command exists without checking the repository.

## 3. Source of truth and conflict handling

1. Approved specification documents define intended product and system behaviour.
2. The selected task file defines the scope and acceptance criteria for that task, within the approved specifications.
3. `LOOP_WORKFLOW.md` defines the development process; `TEST.md` defines Phase 1 verification.
4. Existing code shows the current implementation. It does not silently override an approved specification.
5. If specifications conflict, identify the exact documents and requirements in conflict, explain the impact, and stop for a developer decision. Do not invent precedence or choose the easiest interpretation.
6. If a requirement is ambiguous or incomplete, ask for clarification before implementing behaviour that depends on it.
7. Never silently change product requirements, architecture, database semantics, REST contracts, WebSocket contracts, or task acceptance criteria.
8. After an approved change, update every affected source document and task file before continuing.

## 4. Agent role and working style

The developer owns product decisions and approves scope and implementation plans. Act as a technical collaborator and teacher.

- Work on exactly one task at a time.
- Teach the concepts needed for the selected task before implementation. Explain them in Relay's context, including relevant data flow, invariants, failure modes, and trade-offs.
- Help the developer build understanding; generated code is not a substitute for learning.
- Explain unfamiliar APIs, SQL, Redis operations/Lua, lifecycle behaviour, and security-sensitive logic.
- Prefer simple, maintainable solutions over speculative abstractions.
- Be explicit about assumptions, uncertainty, limitations, failures, and work not performed.
- Do not claim the developer understands or has mastered a concept without evidence from their own explanation or review.

## 5. Approved technology and dependency rules

Follow `PROJECT_SPEC.md` and `ARCHITECTURE.md`. The approved backend direction includes:

- Node.js and Express.js.
- JavaScript with ES Modules. Do not introduce TypeScript.
- PostgreSQL through `pg` and parameterized raw SQL. Do not introduce Prisma or another ORM.
- Redis for Pub/Sub, presence, and shared rate-limit state.
- `ws` for WebSockets.
- Zod for external input and event validation.
- Pino for structured application logging.
- Argon2id for password hashing and JWT authentication.
- Swagger/OpenAPI for REST API documentation.
- Helmet, CORS, `cookie-parser`, and `dotenv` as specified.
- AWS Secrets Manager for production secrets, as specified.

Rules:

1. Reuse shared infrastructure and configuration. Do not initialize duplicate pools, Redis clients, loggers, or shared services inside feature modules.
2. Use Pino for application logs. Do not add ad hoc `console.log` logging.
3. Use parameterized SQL. Never interpolate untrusted values into SQL strings.
4. Keep API documentation aligned with the approved API contract.
5. Do not add, remove, or replace dependencies without explaining why and receiving developer approval.
6. Do not change the stack or introduce services, queues, caches, infrastructure, or architectural patterns that are not approved by the specifications.
7. Do not add a local-only fallback where the specifications require shared Redis-backed behaviour or fail-closed handling.

## 6. Architecture and code organization

Preserve the modular monolith. Follow the documented architecture and repository conventions.

- Follow `routes → controller → service → repository` where those layers apply.
- Routes declare endpoints and middleware.
- Controllers coordinate transport requests and responses. Keep business rules and SQL out of controllers.
- Services own business rules, domain authorization, and transaction orchestration.
- Repositories own SQL statements and row mapping. They do not create HTTP responses or publish socket events.
- Validate untrusted input at the appropriate boundary using the approved Zod conventions.
- Cross-module operations use the other module's service interface. Do not reach into another module's repository or create circular dependencies.
- Keep WebSocket transport lifecycle and dispatch responsibilities in the documented gateway/handler layers.
- Keep module responsibilities clear and changes limited to the selected task.
- Use documented error conventions and preserve transaction, idempotency, ordering, and race-condition requirements.
- Add comments only for non-obvious logic, invariants, security requirements, ordering, transaction boundaries, or concurrency handling.
- Do not perform unrelated refactoring.

## 7. Mandatory task workflow

Follow `LOOP_WORKFLOW.md` for every task. The required sequence is:

**Learn → Understand → Plan → Approve → Implement → Verify → Review → Record learning → Accept**

Before editing code, the agent must:

1. Confirm exactly which task is selected and verify its dependencies.
2. Read the task and relevant specifications; inspect the repository and affected code.
3. Explain the concepts needed for the task and check understanding for non-trivial concepts.
4. Summarize goal, scope, exclusions, dependencies, specification references, acceptance criteria, risks, and ambiguities.
5. Present a file-level implementation plan, data/control flow, and task-specific Phase 1 Verification checklist.
6. Wait for explicit developer approval of the plan and acceptance criteria.

After approval:

1. Implement only the approved task scope.
2. Explain important implementation decisions as the work proceeds.
3. Run only applicable Phase 1 checks defined by `TEST.md` and the task.
4. Review the final diff against the approved plan and acceptance criteria.
5. Update the task learning record at `docs/learning/TASK-XXX.md`, using the exact task identifier.
6. Report implementation, files changed, decisions, learning, exact verification actions and outcomes, known issues, and acceptance status.
7. Stop and wait for explicit developer review and acceptance. Never self-accept or start the next task automatically.

Do not skip approval gates because a task appears small. Approval for one task does not approve another task. If the developer explicitly changes the workflow for a particular task, follow that instruction for that task only.

## 8. Phase 1 verification rules

`TEST.md` is the authority for Phase 1. It intentionally defines **only minimal, task-specific verification during loop engineering**.

- Every task must have a short `Phase 1 Verification` checklist derived from its acceptance criteria and changed code paths.
- Select only applicable checks: static/module or startup checks, primary behaviour, important negative paths, persistence/state, relevant external boundaries, and regression smoke checks where appropriate.
- Prefer existing lightweight checks. Inspect `package.json` and the repository before using or naming scripts.
- The cumulative smoke command is `npm run smoke` only after the task that creates `scripts/smoke.js` and the package script has been completed. Until then, record it as `Not available yet`.
- Do not create a permanent automated test file for every task merely to satisfy Phase 1.
- Do not build or run comprehensive unit, integration, API, WebSocket, security, concurrency, end-to-end, regression, performance, or load-test suites as part of Phase 1.
- Use isolated test identities and resources. Clean up only resources created by the current test. Never flush a shared Redis database.
- Do not weaken production security controls to make local verification pass.
- Record exact commands or manual steps and actual outcomes using `Passed`, `Failed`, `Blocked`, `Not run`, or `Not available yet`.
- Never claim a check passed unless it was executed and passed. Distinguish automated checks from manual verification.
- If verification exposes a specification conflict, stop and request a decision rather than silently changing behaviour.

Do not expand `TEST.md` to include Phase 2 test plans. Any later comprehensive testing phase is governed by separately approved project planning, not by this Phase 1 guide.

## 9. Learning records

Maintain one Markdown learning record per task at:

```text
docs/learning/TASK-001.md
docs/learning/TASK-002.md
...
```

Follow the template and quality rules in `LOOP_WORKFLOW.md`. A record should capture:

- Task goal, scope, and final status.
- Concepts learned and explanations in the developer's own words where possible.
- Where Relay uses each concept and why the design was chosen.
- Architecture, request/event flow, data changes, and important invariants.
- Implementation decisions and trade-offs.
- Meaningful debugging symptoms, evidence, root causes, and fixes.
- Exact Phase 1 verification commands/actions and actual results.
- Questions, unresolved points, knowledge gaps, and next learning targets.
- Final reflection.

Do not fabricate the developer's understanding. Do not record tests as automated if they were manual. Do not claim verification that did not happen. Never include secrets, tokens, credentials, or sensitive user data.

## 10. Security and configuration

- Never hardcode or commit credentials, tokens, private keys, or real secrets.
- Never commit a real `.env` file. Keep `.env.example` free of secrets.
- Do not log passwords, JWTs, cookies, tokens, message bodies, or other sensitive payloads.
- Validate untrusted HTTP and WebSocket input.
- Enforce authentication and authorization at the correct boundaries, including resource ownership and group membership.
- Use parameterized database queries.
- Preserve Origin/CSRF, CORS, cookie, rate-limit, authentication, and authorization protections.
- Do not blindly trust forwarded headers. Follow the approved `TRUST_PROXY` configuration and deployment topology.
- Apply test-only configuration overrides only in isolated test environments.

## 11. Change management and repository safety

- Keep changes scoped to the selected task and make changes reviewable.
- Do not commit unless the developer's workflow explicitly permits or requests it.
- Never discard, reset, overwrite, or reformat unrelated user changes.
- Keep migrations, source code, configuration, documentation, and task definitions consistent.
- If an implementation requires a contract or scope change, pause, explain the evidence and impact, propose the smallest change, and wait for approval. Update affected specifications and task files before implementation resumes.
- Do not leave placeholder implementations, fake success responses, swallowed errors, or TODOs that conceal unmet acceptance criteria.

## 12. Definition of done for a task

A task is ready for developer review only when:

- The approved scope has been implemented without unrelated work.
- Acceptance criteria are met, or unmet/blocked criteria are explicitly explained.
- Applicable Phase 1 checks have actual recorded outcomes.
- Failures are fixed or clearly escalated, never hidden or relabeled.
- Relevant persisted state and external boundaries have been checked where applicable.
- The final diff has been reviewed for correctness, scope, and sensitive-data leaks.
- The task learning record is complete and accurate.
- The completion report identifies implementation, learning, verification evidence, limitations, and acceptance status.

The developer must explicitly review and accept the task before work moves to the next dependency-ready task.
