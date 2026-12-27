# TASK-002: Database Schema and Migrations

**Status:** Not started  
**Task type:** Phase 1 implementation  
**Learning record:** `docs/learning/TASK_002.md`

## Objective

Implement the approved PostgreSQL schema and ordered SQL migrations defined by `DATABASE.md`, using the migration runner established in TASK-001.

## Hard dependencies

- TASK-001: PostgreSQL/Compose foundation and one-shot migration runner.

## Requirements and scope

1. Read `DATABASE.md` completely before writing SQL. Treat it as the source of truth for tables, enums, columns, constraints, indexes, foreign keys, deletion policies, and SQL conventions.
2. Implement only approved schema objects. Do not invent tables, columns, enums, fields, relationships, or indexes.
3. Use the migration runner from TASK-001. Do not create a second migration framework or bypass its advisory lock/tracking behavior.
4. Keep migrations ordered, deterministic, tracked, and safe to rerun through the runner. A migration already recorded as applied must not be applied again.
5. Use PostgreSQL-native types and constraints as specified, including UUID identifiers and UTC `timestamptz` timestamps where defined.
6. Preserve the approved relational model:
   - Do not create a `conversations` table. A direct conversation is represented by its two participant user IDs.
   - Do not invent profile tables or profile fields.
   - Keep direct and group messages in the approved separate data structures.
7. Add database constraints for invariants that are explicitly assigned to the database in `DATABASE.md`; do not rely solely on application validation for those invariants.
8. Use parameterized SQL in any migration tooling that executes dynamic values. Do not interpolate untrusted values into SQL.
9. Keep seed data separate from schema migrations. Do not make production migrations depend on development seed data.
10. If `DATABASE.md` contains an ambiguity or conflicts with another approved specification, stop and report the exact conflict for developer resolution. Do not silently alter the schema contract.

## Acceptance criteria

- [ ] All approved schema objects are created by migrations.
- [ ] No unapproved tables, columns, enums, relationships, or indexes are introduced.
- [ ] A fresh database can be built entirely through the TASK-001 migration runner.
- [ ] Migration history is recorded correctly.
- [ ] A second migration run reports zero pending migrations and makes no schema changes.
- [ ] Constraints, foreign keys, deletion policies, and indexes match `DATABASE.md`.
- [ ] Direct conversations are not represented by an added conversations table.
- [ ] Seed data, if any, is not required for schema migration success.

## Plan-first gate

Before changing code, the agent must:

1. Inspect the approved specifications and current repository state.
2. Confirm this task agrees with those specifications.
3. Present concrete acceptance criteria and an implementation plan.
4. Identify expected files, schema effects, migration order, and risks.
5. Wait for explicit developer approval before implementation.

If repository state or approved specifications contradict this task, do not guess or silently modify specifications. Explain the conflict and propose the smallest correction.

## Mandatory Phase 1 verification

Keep verification minimal and derived from this task's acceptance criteria:

- Run the migration runner against a fresh empty database.
- Verify expected tables, constraints, indexes, foreign keys, and enum definitions exist.
- Run the migration runner a second time and verify it reports no pending migrations.
- Run relevant SQL syntax/import/startup checks.
- `npm run smoke`: **Not available yet** until TASK-003 creates `scripts/smoke.js`; do not invoke a nonexistent command.
- Record exact commands and actual results in `docs/learning/TASK_002.md`.
- Do not add a separate persistent smoke script or comprehensive automated test suite.

The only cumulative smoke entry point is `npm run smoke`, backed by `scripts/smoke.js`, introduced in TASK-003.

## Explicit exclusions

- Do not invent schema objects or change approved database semantics.
- Do not implement repositories, APIs, authentication, or feature business logic.
- Do not add a second migration runner.
- Do not make seed data a prerequisite for applying migrations.

## Definition of done

- [ ] Implementation matches approved specifications.
- [ ] Acceptance criteria are verified with actual commands/results.
- [ ] Cumulative smoke: **Not available yet** because `scripts/smoke.js` is introduced in TASK-003.
- [ ] Diff is reviewed for unrelated changes and scope expansion.
- [ ] `docs/learning/TASK_002.md` records actual implementation and verification.
- [ ] Limitations, skipped checks, and unresolved issues are reported honestly.
- [ ] Developer reviews and explicitly accepts the task.

The agent may report the task as ready for developer review. Only the developer can mark it accepted.
