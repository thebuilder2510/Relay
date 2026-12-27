# Relay V1 Testing Guide

**Scope:** Phase 1 verification during loop engineering only  
**Applies to:** Relay V1 backend tasks `TASK-001` through `TASK-017`

---

## 1. Purpose

This document defines the minimum verification required while implementing Relay V1 one task at a time.

Phase 1 is a fast feedback loop. Its purpose is to catch obvious implementation defects close to the change that introduced them. It is not intended to establish comprehensive test coverage or prove production readiness.

Each task must define a short, task-specific **Phase 1 Verification** checklist derived from:

- The task's approved acceptance criteria.
- The modules and code paths changed.
- The external boundaries affected by the change.
- Any previously implemented behaviour that could reasonably regress.

Run only checks that apply to the selected task. Do not turn this guide into a mandatory, identical checklist for all 17 tasks.

## 2. Phase 1 Principles

1. **Verify the smallest complete slice.** Check the behaviour introduced by the current task, not the entire application after every change.
2. **Test the real boundary when relevant.** If a task changes PostgreSQL access, Redis interaction, HTTP behaviour, WebSocket behaviour, or Docker configuration, verify that boundary when practical.
3. **Prefer existing lightweight checks.** Reuse existing package scripts, the cumulative smoke command, and focused manual checks.
4. **Do not create test infrastructure prematurely.** Do not add a permanent automated test file for every task merely to satisfy Phase 1.
5. **Do not over-test unrelated features.** Run regression smoke checks only for features or boundaries that the current change could affect.
6. **Preserve production security settings.** Never weaken authentication, authorization, Origin/CSRF, cookie, rate-limit, or other security controls just to make a local check pass.
7. **Keep test data isolated.** Use dedicated test identities and resources. Clean up only resources created by the current test run.
8. **Report evidence honestly.** Record the exact command or manual action and its actual result. Never mark an unexecuted check as passed.
9. **Stop on specification conflicts.** If a check exposes a conflict or ambiguity in an approved specification, report it and obtain a decision before changing behaviour.

## 3. Applicable Verification Types

Choose from the following categories. A task normally needs only a small subset.

### 3.1 Static and module checks

Use when source files, imports, exports, configuration, or module boundaries change.

Possible checks:

- Run the repository's configured lint or formatting check, if one exists and is relevant.
- Run a JavaScript syntax check on changed files when useful.
- Verify changed modules can be imported or loaded.
- Check that required environment variables are read and validated as expected.

Do not invent package scripts or claim a lint tool exists before inspecting `package.json` and the repository.

### 3.2 Process startup checks

Use when a task changes server startup, configuration, dependency initialization, or process lifecycle.

Verify as applicable:

- The affected process starts successfully.
- Required configuration is loaded.
- Required dependencies connect or fail with the documented error behaviour.
- The process shuts down cleanly when shutdown behaviour was changed.

Do not require a full-stack restart for a change that cannot affect startup.

### 3.3 Primary behaviour checks

Every task must verify its principal observable behaviour at least once, using the narrowest practical method.

Examples:

- An HTTP endpoint returns the expected status and response shape.
- A WebSocket event follows the documented event and ACK contract.
- A database operation produces the expected persisted state.
- A Redis operation updates or reads the expected key or publication.
- A migration applies successfully and creates the expected schema object.
- A Docker service builds and starts with the intended configuration.

Use a manual check or a focused automated check. Phase 1 does not require a permanent automated test for every behaviour.

### 3.4 Important negative-path checks

Add a negative-path check only when it is important to the task's acceptance criteria or when the change affects a security, authorization, validation, or failure boundary.

Examples include:

- Invalid input is rejected.
- An unauthenticated or unauthorized request is rejected.
- A missing or unavailable dependency produces the documented failure response.
- An invalid WebSocket event is rejected without crashing the process.
- A forbidden Origin is rejected where Origin validation applies.

Do not mechanically test every possible error condition during Phase 1. Broader edge-case and security coverage is outside this document's scope.

### 3.5 Persistence and state checks

Use when a task creates or changes persistent state.

Verify the important state transition, not only the API or socket response. Depending on the task, inspect PostgreSQL through `psql` or pgAdmin, or inspect Redis through `redis-cli`.

For transaction-sensitive operations, verify the key observable outcome and relevant invariants. Do not attempt exhaustive race or concurrency testing during Phase 1.

### 3.6 Boundary-specific checks

Use only when the task touches the corresponding boundary:

| Changed area | Appropriate Phase 1 verification |
|---|---|
| PostgreSQL / migrations | Connect from the backend container; apply the relevant migration; inspect the expected table, constraint, or index; verify the primary query or mutation when implemented. |
| Redis | Confirm the backend can connect; verify the relevant key or Pub/Sub interaction; check the documented unavailable-dependency behaviour if that is part of the task. |
| REST API | Exercise the changed route using the project's available API tooling; verify status, response shape, and the primary validation/authentication behaviour relevant to the task. |
| WebSocket | Connect with an authorized test client; exercise the changed event; verify the expected event/ACK and any relevant state change. |
| Docker / Compose | Build or start the affected service through Docker Compose; inspect service health and logs; verify the intended service-to-service connection when relevant. |
| Configuration | Start the affected process with valid configuration and, when material, verify that invalid or missing required configuration fails clearly. |

### 3.7 Regression smoke checks

Run a regression smoke check only for existing behaviour that the current change could reasonably break.

Relay uses one cumulative smoke command:

```bash
npm run smoke
```

The command is backed by:

```text
scripts/smoke.js
```

The smoke script is introduced in the task that creates it and should be extended as stable features are implemented. Until that task has created the script and command, record the cumulative smoke check as **Not available yet**, not as passed or failed.

Do not create multiple competing smoke commands or separate persistent smoke runners for individual tasks.

## 4. Task-Specific Verification Selection

For each task, select only the checks justified by its acceptance criteria and impact.

A typical task may need:

1. One static/module or startup check, if applicable.
2. One primary behaviour check.
3. One persistence or boundary check, if applicable.
4. One important negative-path check, if required by the task.
5. One relevant regression smoke check, if the cumulative smoke command exists and the change could affect covered behaviour.

This is guidance, not a fixed minimum count. A task may need fewer checks. A task with multiple materially different acceptance criteria may need more than one primary behaviour check.

Do not add comprehensive unit, integration, API, WebSocket, security, concurrency, end-to-end, regression, or performance suites as part of Phase 1. Do not run load tests as a routine task-level check.

## 5. Test Data and Environment Safety

- Use a dedicated local development/test environment, not production data.
- Use unique test identities for repeatable smoke runs.
- Use test-only configuration overrides only in an isolated test environment.
- Keep production security defaults intact. Do not globally disable Origin checks, CSRF protections, authentication, authorization, or rate limits for testing.
- If a test needs short JWT expiry or presence intervals, apply those values only to the isolated test process/environment.
- Do not weaken production rate-limit or resource-limit defaults to make tests easier.
- Clean up only the database rows, Redis keys, and other resources created by that test run.
- Use a dedicated smoke-test Redis namespace or clean only known smoke-test keys. Never flush a shared Redis database.
- Do not run multiple persistent smoke-test runners against the same test identities or resources.
- Send the allowed Origin on state-changing cookie-authenticated requests. Where relevant, verify that a disallowed Origin is rejected rather than disabling the protection.
- Never place real credentials, JWTs, cookies, or secrets in committed test files or logs.

## 6. Phase 1 Verification Record

Every task definition must contain a short section titled **Phase 1 Verification**. Tailor it to the task. Use this format:

```markdown
### Phase 1 Verification

- [ ] **Check:** <specific behaviour or condition>
  - **Method:** <command, API request, WebSocket action, database inspection, or manual step>
  - **Expected:** <observable result>
- [ ] **Check:** <another applicable check, if needed>
  - **Method:** <how it will be checked>
  - **Expected:** <observable result>
- [ ] **Regression smoke:** `npm run smoke` (only if the script exists and the change could affect covered behaviour)
```

The task checklist describes what should be verified. It must not be pre-marked as passed.

## 7. Recording Actual Results

After implementation, record actual verification outcomes in the task's learning record under the approved learning-record location.

For every check, record:

- Whether it was automated or manual.
- The exact command or concise reproduction steps.
- The actual result: **Passed**, **Failed**, **Blocked**, **Not run**, or **Not available yet**.
- Relevant output or evidence, without secrets or sensitive data.
- Any failure, fix, limitation, or follow-up required.

Use these status meanings consistently:

| Status | Meaning |
|---|---|
| Passed | The check was executed and the expected result was observed. |
| Failed | The check was executed and did not meet the expected result. |
| Blocked | The check could not be completed because a dependency, environment, or unresolved decision prevented it. |
| Not run | The check was applicable but was not executed. State why. |
| Not available yet | The required script, service, or feature does not exist at this point in the task sequence. |

A task is ready for developer review only after its applicable Phase 1 checks have been run or any unrun/blocked checks have been explicitly explained. A failed check must be fixed or clearly escalated; it must not be hidden or relabeled as passed.

## 8. Explicit Phase 1 Exclusions

The following are not Phase 1 requirements:

- Building a comprehensive unit-test suite.
- Building full integration or end-to-end test suites.
- Exhaustive REST API or WebSocket contract testing.
- Full authentication, authorization, and security test matrices.
- Exhaustive validation and edge-case matrices.
- Race-condition, concurrency, stress, soak, or load testing.
- Performance benchmarking and capacity testing.
- Full regression testing across every completed feature after every task.

Keep Phase 1 small and focused. The goal is reliable incremental development, not a premature test-suite project.
