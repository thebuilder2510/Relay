# Relay V1 Phase 1 Task Roadmap

This roadmap defines the intended implementation order and hard task dependencies for Relay V1. The approved specifications are the source of truth for product behavior, architecture, database design, HTTP APIs, and WebSocket events. This roadmap organizes implementation; it does not override those specifications.

Before starting any task, inspect the current repository state and the relevant specifications. If a task conflicts with an approved specification, stop and report the conflict. Do not silently change requirements or invent behavior.

## 1. Task sequence and hard dependencies

| Task | Name | Hard dependencies | Notes |
|---|---|---|---|
| TASK-001 | Database and Docker Setup | None | Establish local infrastructure, including PostgreSQL and Redis, and the migration service workflow. |
| TASK-002 | Database Schema and Migrations | TASK-001 | Implement schema and versioned migrations. |
| TASK-003 | Backend Foundation | TASK-001, TASK-002 | Backend startup must wait for the migration service to complete successfully, not merely for PostgreSQL/Redis health. Creates `scripts/smoke.js` and the cumulative `npm run smoke` command. |
| TASK-004 | Authentication Foundation | TASK-002, TASK-003 | Authentication primitives and shared auth infrastructure. |
| TASK-005 | Registration, Login and Signout | TASK-004 | Implements the approved E.164 identity, password, JWT, proxy-trust, and rate-limit policies. |
| TASK-006 | User Read Endpoints | TASK-005 | Includes stable cursor pagination for the user directory. |
| TASK-007 | Direct Message History and Cursor Pagination | TASK-002, TASK-003, TASK-005 | Preserve PostgreSQL timestamp microseconds in cursor values. |
| TASK-008 | WebSocket Gateway Foundation | TASK-003, TASK-004 | Includes handshake authentication, connection limits, frame limits, and local connection management. |
| TASK-009 | WebSocket Direct Messaging | TASK-002, TASK-005, TASK-008 | Direct messaging over WebSockets; no HTTP `POST /messages` endpoint. |
| TASK-010 | Redis Pub/Sub Integration | TASK-009 | Shared Pub/Sub infrastructure and message notification routing. |
| TASK-011 | Group Management | TASK-002, TASK-003, TASK-005 | Group lifecycle and membership operations. |
| TASK-012 | Group Messaging and History | TASK-002, TASK-008, TASK-010, TASK-011 | Group messaging, authorization, and history. |
| TASK-013 | Typing Events and Membership Cache | TASK-010, TASK-011 | Membership invalidation publication/consumption and typing authorization cache. TASK-012 is not a hard dependency. |
| TASK-014 | Read Receipts and Read State | TASK-009, TASK-010 | Read transitions and sender notifications. |
| TASK-015 | Presence Leases and Heartbeat | TASK-008, TASK-010 | Owns lease lifecycle and atomic active-user index; does not publish presence events. |
| TASK-016 | Presence Sweeper, Online Snapshot and Events | TASK-015 | Owns expiry sweeping, snapshots, cross-instance coordination, and online/offline event publication. |
| TASK-017 | Presence-Based Message Delivery Reconciliation | TASK-009, TASK-010, TASK-015, TASK-016 | Send-time delivery and reconnect reconciliation; reconnect does not replay message bodies. |
| TASK-018 | Persistent Direct Conversations & Latest Message Tracking | TASK-007, TASK-009 | Direct conversation persistence, canonical ordering, monotonic updates, and GET /api/v1/conversations. |
| TASK-019 | Frontend Persistent Conversation Integration | TASK-018 | Authoritative backend conversation hydration, microsecond ordering, race condition mitigation, and keyset pagination. |

Dependencies are hard prerequisites, not a requirement to execute tasks strictly in numeric order. Where independent tasks are available, select the next task deliberately and obtain explicit approval before implementation.

## 2. Approved decisions to apply

The following decisions are already settled in the approved specifications. Do not treat them as open questions or re-open them during implementation unless an actual specification conflict is found.

### Identity, authentication and security

- Account identity is an international E.164 phone number, not email.
- Password length is 12–128 characters. Spaces and Unicode are allowed. Do not trim passwords or require character-class composition rules.
- Password hashing uses Argon2id.
- JWT expiry is 24 hours by default and configurable through `JWT_EXPIRES_IN=24h`. There is no refresh-token flow in V1.
- `TRUST_PROXY=false` by default. Production must explicitly configure the trusted proxy topology/hops/addresses. Never blindly trust forwarded headers.
- Signup rate limits: 5 per IP and 5 per normalized account identifier per 15 minutes.
- Signin rate limits: 10 per IP and 10 per normalized account identifier per 15 minutes.
- Authenticated HTTP mutations: 60 per user and 120 per IP per minute.
- WebSocket handshake attempts: 10 per user and 30 per IP per minute.
- Message send: 30 per user per minute.
- Typing: 5 per user/target/group per second.
- Signout uses the general authenticated HTTP mutation limits; it has no separate counter.

### Redis and membership cache

- Redis is used for shared Pub/Sub and presence. PostgreSQL remains the source of truth.
- Pub/Sub channels: `relay:pubsub:messages`, `relay:pubsub:presence`, and `relay:pubsub:membership`.
- Pub/Sub messages use the approved versioned envelope with an event name, version, UTC `occurredAt`, and event-specific payload. Validate incoming messages; safely ignore and log unknown event types.
- Membership cache is an optimization for typing authorization only. Message-send authorization always checks PostgreSQL.
- After a membership mutation commits, invalidate the local cache and publish an invalidation event. If publishing fails, log and record a metric; the 30-second TTL is the fallback.
- If Pub/Sub is unavailable, disable membership-cache reads and query PostgreSQL for typing authorization. On Pub/Sub reconnect, clear the local cache before resuming cache reads.
- Membership cache configuration: `MEMBERSHIP_CACHE_TTL_MS=30000` and `MEMBERSHIP_CACHE_MAX_ENTRIES=10000`.

### Presence ownership and configuration

- TASK-015 owns lease add/refresh/remove, the per-user connection sorted set, the per-connection companion key, and the global `relay:presence:active_users` index. Its atomic operations return transition results and do not publish events.
- TASK-016 owns expiry sweeping, online snapshots, cross-instance coordination, and online/offline event publication. It extends TASK-015's index and must not duplicate its lease/index ownership.
- Use atomic Redis scripts to maintain lease state and the global index. The sweeper queries `relay:presence:active_users` by expiry score; do not use `SCAN` or `KEYS` for presence discovery.
- Presence configuration: heartbeat 25,000 ms, lease TTL 75 seconds, sweep interval 15,000 ms.

### WebSocket and delivery behavior

- WebSocket limits: 5 connections per user, 20 per IP, 10,000 ms handshake timeout, and 65,536-byte maximum frame.
- JWT expiry is enforced for established sockets using the token's `exp`; close with code `4001` and reason `AUTH_EXPIRED`, then clear the timer.
- ACKs are used for `send_message`, `send_group_message`, and `read_messages`. Typing is fire-and-forget. ACKs are sent directly by the sender's gateway; Redis routes recipient notifications.
- Read operations use database-returned IDs, not client-supplied IDs, for state-change notifications. Only newly delivered rows belong in `delivered_messages`; rows actually marked read belong in `read_messages`.
- Send-time delivery uses a conditional database transition and publishes only if that transition succeeds. Reconnect creates the presence lease before querying pending messages, marks pending rows delivered transactionally, and sends `delivered_messages` grouped by original sender. It does not replay message bodies.
- Redis Pub/Sub is transient, not a durable outbox. A notification that fails after a database commit is not guaranteed to be delivered later.

### Data and group behavior

- There is no conversation table. A direct conversation is identified by its two user IDs.
- There is no profile subsystem or invented profile fields in V1.
- Direct message history is `GET /messages?userId=...`; group history is `GET /groups/:id/messages`.
- History pagination defaults to 50 and has a maximum of 100. Use the `(created_at, id)` cursor and preserve PostgreSQL's six-digit timestamp fractional precision.
- User-directory pagination uses a stable `(created_at, id)` cursor, applies filters before pagination, and returns `nextCursor`.
- A group cannot be left, or have its last admin removed/demoted, while doing so would leave it without an admin. The last admin may explicitly delete the group. Admins may remove other members; members may leave themselves.

### Failure behavior and migrations

- Shared rate limits fail closed with `503` when Redis is unavailable. New WebSocket connections are rejected; readiness is false. PostgreSQL-only HTTP reads may continue when PostgreSQL is healthy. Do not silently fall back to local-only shared limits or presence.
- Run migrations separately with `npm run migrate`. Docker Compose uses a one-shot migration service; backend startup depends on `service_completed_successfully`. Migrations use an advisory lock and `schema_migrations` table.
- Use the approved error codes and HTTP status mappings in `API_SPEC.md`; do not introduce competing error conventions.

## 3. Architectural corrections and implementation guardrails

- Use the modular monolith and the approved module/layer boundaries in `ARCHITECTURE.md`.
- Use JavaScript ES Modules, Node.js, Express, PostgreSQL through `pg` and raw SQL, WebSockets, and Redis as specified. Do not introduce TypeScript or an ORM.
- Keep the backend flow `routes → controllers → services → repositories`.
- Do not add a conversation table, profile subsystem, or HTTP `POST /messages` endpoint.
- Redis Pub/Sub routes recipient notifications. Sender acknowledgements remain on the sender gateway.
- Membership cache is limited to typing authorization; authoritative message authorization queries PostgreSQL.
- TASK-015 owns presence leases/index; TASK-016 owns sweeping/snapshots/events.
- Exactly one cumulative smoke command is used: `npm run smoke`, backed by `scripts/smoke.js` from TASK-003. Before TASK-003 creates it, record it as `Not available yet`; do not claim it ran.
- Task statuses begin as `Not started`. Only the developer changes a task's status after review and acceptance.

## 4. Canonical documentation

The following files are the canonical project documents. Keep references and filenames consistent; do not maintain competing active versions under old names.

| File | Purpose |
|---|---|
| `PROJECT_SPEC.md` | Product scope and requirements |
| `ARCHITECTURE.md` | System architecture and module boundaries |
| `DATABASE.md` | Schema, constraints, indexes, and database behavior |
| `API_SPEC.md` | HTTP API contracts, validation, errors, and rate limits |
| `WEBSOCKET_SPEC.md` | WebSocket protocol, events, acknowledgements, and lifecycle |
| `LOOP_WORKFLOW.md` | Mandatory task execution and learning workflow |
| `TEST.md` | Phase 1 task-level verification only |
| `AGENTS.md` | Repository-wide agent instructions and guardrails |
| `README_TASK_ROADMAP.md` | Task order, dependencies, and implementation guardrails |

In the repository, keep these under the approved documentation location (for example, `docs/` if that is the established repository structure) and use the exact filenames. If a required file is missing or differently named, report the discrepancy and ask before creating a competing source of truth.

## 5. Learning records

Learning is mandatory for every task. Create one record per task at `docs/learning/TASK-001.md`, `docs/learning/TASK-002.md`, and so on. Use the exact hyphenated task identifier format.

Each learning record should capture, as applicable:
- Concepts learned and explanations in the developer's own words.
- The task's execution flow and how the relevant components interact.
- Important invariants, failure modes, and trade-offs.
- Decisions made and why.
- Debugging work, root causes, and fixes.
- Verification commands and their actual results.
- Remaining knowledge gaps and next learning targets.
- A short reflection on what is now understood better.

Do not fabricate learning outcomes or verification evidence. Task definition files describe intended work; learning records capture what actually happened.

## 6. Workflow and acceptance gates

Follow `LOOP_WORKFLOW.md` and `AGENTS.md` for every task:

1. **Inspect:** Read the relevant approved specifications, task file, repository state, and existing implementation.
2. **Learn:** Explain the concepts needed for the task before implementation. Trace the relevant execution flow and discuss important invariants, failure modes, and trade-offs. Check understanding for non-trivial concepts.
3. **Plan:** Present scope, requirements, acceptance criteria, hard dependencies, verification steps, and any unresolved ambiguity.
4. **Approve:** Wait for explicit developer approval before editing code. Approval applies only to the selected task and plan.
5. **Implement:** Work only on the approved task. Do not silently expand scope or alter approved specifications.
6. **Verify:** Run the minimal, relevant Phase 1 checks described by `TEST.md`. Record exact commands and actual outcomes. Extend the cumulative smoke script when appropriate and available.
7. **Review:** Inspect the diff, check for regressions and unintended changes, and report limitations honestly.
8. **Record learning:** Update the task's `docs/learning/TASK-XXX.md` record.
9. **Accept:** Stop and wait for explicit developer review/acceptance before beginning another task.

## 7. Testing phases

- **Phase 1:** Minimal task-level verification during implementation. Follow `TEST.md`; it intentionally contains Phase 1 checks only.
- **Phase 2:** Comprehensive unit, integration, API, database, WebSocket, Redis, security, concurrency, end-to-end, and regression testing. This is a later testing phase and must not be silently added to `TEST.md`.
- **Phase 3:** Docker/runtime validation, AWS deployment, CI/CD, Prometheus/Grafana observability, production-like load testing, and failure testing.

Do not mark a task complete merely because code was written. Report `Passed`, `Failed`, `Blocked`, `Not run`, or `Not available yet` accurately, with evidence.

## 8. Current roadmap status

All TASK-001 through TASK-019 start as **Not started** unless the developer explicitly records a different status after review and acceptance. This roadmap does not claim that any task has been implemented, verified, or accepted.
