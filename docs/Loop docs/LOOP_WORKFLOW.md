# Relay V1 Loop Workflow

**Purpose:** Define how Relay V1 is planned, implemented, learned, verified, reviewed, and accepted one task at a time.

**Scope:** This is the development execution workflow. It does not replace the product, architecture, database, API, WebSocket, task, or testing specifications.

## 1. Source of truth and document precedence

Use the following documents together:

- `PROJECT_SPEC.md`: product scope, requirements, constraints, and approved V1 decisions.
- `ARCHITECTURE.md`: components, responsibilities, runtime, and data flow.
- `DATABASE.md`: schema, constraints, indexes, migrations, and query contracts.
- `API_SPEC.md`: HTTP routes, validation, responses, errors, and authorization.
- `WEBSOCKET_SPEC.md`: handshake, events, ACKs, connection lifecycle, and delivery behaviour.
- `TEST.md`: Phase 1 verification rules only.
- `TASK-XXX.md`: the selected task's exact implementation scope, dependencies, and acceptance criteria.
- `AGENTS.md`: coding-agent operating instructions.

If documents conflict, do not choose whichever instruction is easiest. Stop, identify the exact conflict, describe the affected behaviour and documents, and request a decision. After approval, update every affected source-of-truth document before implementation continues.

Do not silently broaden V1 or introduce infrastructure that is not approved. Keep the agreed modular-monolith structure and boundaries.

## 2. The development loop

Every task follows this sequence:

> **Learn → Understand → Plan → Approve → Implement → Verify → Review → Record learning → Accept**

A task is not complete merely because code has been written or the server starts.

### Step 1: Select exactly one task

- Select the next task whose dependencies are complete.
- Read the entire task file, including dependencies, scope, acceptance criteria, and Phase 1 Verification.
- Read only the relevant sections of the specifications, then inspect the existing code before proposing changes.
- Confirm the repository state and identify unrelated uncommitted changes. Do not overwrite or discard the user's work.
- Do not start a dependent or neighbouring task early.

### Step 2: Learn the concepts needed for the task

Learning is a required part of this project, not an optional explanation after coding.

Before implementation, identify the concepts the task depends on. Examples include HTTP lifecycle, SQL transactions, indexes, JWT verification, WebSocket upgrades, Redis sorted sets, Lua atomicity, Pub/Sub, Docker networking, or observability.

For each relevant concept:

1. Explain what it is in the context of Relay.
2. Explain why this task needs it.
3. Trace the request/event/data flow through the relevant modules.
4. Identify the important invariants, failure modes, and trade-offs.
5. Check understanding with a short explanation, prediction, or question before moving on when the concept is non-trivial.

Do not turn every task into a broad tutorial. Teach only what is necessary to understand the implementation, but go deep enough that the developer can explain the design and debug it independently.

The coding agent should not hide important decisions behind generated code. Explain unfamiliar APIs, SQL, Redis commands/scripts, lifecycle hooks, and security-sensitive operations. The developer should understand what the code does, why it is needed, and what could go wrong.

### Step 3: Inspect and define the task boundary

Before editing, produce a concise task brief containing:

- **Goal:** the behaviour being added or changed.
- **In scope:** the exact modules, routes, events, schema objects, or configuration covered.
- **Out of scope:** adjacent features explicitly not being implemented.
- **Dependencies:** completed tasks and required services.
- **Specification references:** the relevant sections of the source documents.
- **Acceptance criteria:** observable conditions that must be true.
- **Risks/unknowns:** ambiguities, migration risks, compatibility concerns, and failure modes.

Inspect the current implementation and repository conventions. Do not assume a file, script, package, or service exists until confirmed.

### Step 4: Present the implementation plan and wait for approval

Before making changes, present:

1. The proposed file additions/changes.
2. The responsibility of each changed module.
3. The data/control flow for the feature.
4. The implementation sequence.
5. The task-specific Phase 1 Verification checks, aligned with `TEST.md`.
6. Any decisions that require user approval.

Wait for explicit approval. Do not treat silence, a previous approval, or approval of a different task as approval for this task.

If a specification conflict or missing decision blocks a correct plan, stop and ask only for the decision needed. Do not code around it.

### Step 5: Implement the approved scope only

- Implement one coherent task, not an entire stage or multiple tasks.
- Follow the existing modular-monolith structure: `routes → controller → service → repository`, where those layers apply.
- Keep SQL and persistence details in repositories; keep business rules and orchestration in services.
- Validate untrusted input at the boundary using the approved validation approach.
- Preserve the documented HTTP, database, and WebSocket contracts.
- Use transactions where the specifications require atomic multi-step state changes.
- Treat PostgreSQL as the source of truth for persisted business state.
- Handle dependency failures according to the approved failure policy. Do not invent local fallbacks.
- Keep functions and abstractions proportional to the task. Avoid speculative frameworks, premature generalization, and unrelated refactors.
- Do not leave placeholder implementations, fake success responses, swallowed errors, or TODOs that conceal incomplete acceptance criteria.
- Do not add secrets, real credentials, or sensitive user data to source control or logs.

If implementation reveals a genuine contract conflict, stop and report it. Do not silently modify the specification or implement a different contract.

### Step 6: Run Phase 1 verification

Follow `TEST.md` as the authority for Phase 1. Select only checks relevant to the current task's acceptance criteria and changed boundaries.

Typical applicable checks include:

- Static/module or startup check when source loading or process startup changed.
- One or more primary behaviour checks.
- Persistence/state inspection when data changes.
- A critical negative-path check when validation, authentication, authorization, or dependency failure is involved.
- A relevant regression smoke check if `npm run smoke` exists and the change could affect covered behaviour.

Do not require a permanent automated test file for every task. Do not run a full regression suite, exhaustive security matrix, concurrency suite, or load test as routine Phase 1 work. Do not invent scripts or report commands as available without checking the repository.

Use isolated test resources and unique test identities. Never flush shared Redis or clean data not created by the current test. Do not weaken production security controls to make a test pass.

Record actual commands/actions and outcomes. Use the statuses defined in `TEST.md`: `Passed`, `Failed`, `Blocked`, `Not run`, and `Not available yet`. Never mark an unexecuted check as passed.

### Step 7: Review the implementation

Review the diff against the approved plan and acceptance criteria:

- Does every changed line belong to this task?
- Are layer responsibilities and module boundaries preserved?
- Are authorization and validation enforced at the correct boundary?
- Are database transactions, constraints, and idempotency rules correct where applicable?
- Are errors mapped to the documented contract?
- Are logs useful and free of secrets, tokens, cookies, passwords, and message bodies?
- Are resources, timers, sockets, and clients cleaned up where relevant?
- Are configuration and `.env.example` updates consistent?
- Are migrations safe and ordered correctly?
- Did any unrelated behaviour or dependency change?

Fix defects and rerun the relevant Phase 1 checks after the final code edit. If the task is blocked or a check fails, explain it honestly and do not mark the task accepted.

### Step 8: Update the task learning record

Create or update one learning record for the task at:

```text
docs/learning/TASK-XXX.md
```

Use the exact task identifier, for example `docs/learning/TASK-001.md`. This is the canonical learning-record location. Do not scatter task reflections across unrelated files.

The learning record must capture both technical understanding and execution evidence. Use the template in Section 3. Update it during the task when useful, then complete it before requesting final acceptance.

### Step 9: Report and wait for developer acceptance

Provide a completion report containing:

- What was implemented.
- Files created/changed and why.
- Key design decisions and relevant data/control flow.
- What the developer learned or should now be able to explain.
- Phase 1 checks actually run, exact commands/actions, and actual results.
- Manual state/boundary verification performed.
- Learning-record path.
- Known issues, limitations, and follow-ups.
- Acceptance criteria status: met, not met, or blocked.

Wait for explicit developer review and acceptance before starting the next task. Do not self-accept a task or automatically proceed to the next task.

## 3. Task learning record

Create `docs/learning/` if it does not exist. Keep one Markdown record per task. The learning record is a working engineering notebook, not a generic summary or a copy of the task file.

Use this template:

```markdown
# TASK-XXX: <Task name> Learning Record

## 1. Task outcome
- Goal:
- Final status: In progress / Passed verification / Blocked / Accepted
- Related specifications:

## 2. Concepts learned
For each concept:
- Concept:
- Explanation in my own words:
- Where Relay uses it:
- Why this approach was chosen:
- Important trade-offs or alternatives:

## 3. Architecture and execution flow
- Entry point:
- Request/event flow:
- Modules and their responsibilities:
- Data flow and state changes:
- Important invariants:

## 4. Implementation decisions
| Decision | Reason | Alternatives considered | Consequence |
|---|---|---|---|

## 5. Debugging journal
For each meaningful issue:
- Symptom:
- Evidence/error:
- Root cause:
- Fix:
- What I learned:

## 6. Verification evidence
| Check | Command or reproduction steps | Expected result | Actual result/status | Evidence or notes |
|---|---|---|---|---|

## 7. Questions and unresolved points
- Questions answered:
- Still unclear:
- Blockers or follow-up decisions:

## 8. Self-assessment
- Can I explain the implementation without reading the code? Why/why not?
- Can I trace a request/event through the system?
- Can I explain the important failure modes?
- What would I struggle to implement again from scratch?

## 9. Next learning targets
- Concept to revisit:
- Related concept to learn next:
- Practical exercise or experiment:

## 10. Final reflection
- Most important thing learned:
- Mistake or misconception corrected:
- What I would do differently next time:
```

### Learning-record quality rules

- Write explanations in the developer's own words where possible. The coding agent may help structure or correct them, but must not pretend the developer understands something they have not demonstrated.
- Record why a design was chosen, not only what code was written.
- Record important failed attempts and their root causes. Do not erase the debugging trail once fixed.
- Distinguish verified facts from assumptions and open questions.
- Link concepts to actual Relay modules, SQL statements, events, or configuration.
- Keep it concise enough to revisit, but detailed enough to reconstruct the reasoning later.
- Do not paste secrets, credentials, tokens, personal data, or huge terminal logs into learning records.
- A task may be technically implemented while the learning record still exposes gaps. Those gaps become explicit next learning targets, not reasons to fake understanding.

## 4. Task completion and acceptance gate

A task may be submitted for acceptance only when:

- [ ] The approved task scope was implemented without unrelated work.
- [ ] All acceptance criteria are met, or unmet criteria are explicitly explained.
- [ ] Applicable Phase 1 checks from `TEST.md` have actual recorded outcomes.
- [ ] Failures are fixed or escalated; none are hidden or relabeled.
- [ ] Persistent state and relevant external boundaries were checked when applicable.
- [ ] The final diff has been reviewed.
- [ ] No secrets or sensitive payloads are exposed in logs or committed files.
- [ ] The task learning record exists and contains concepts, decisions, debugging, evidence, and next learning targets.
- [ ] The completion report has been provided.
- [ ] The developer explicitly accepts the task.

Only after explicit acceptance may the workflow move to the next dependency-ready task.

## 5. Git and change management

- Keep changes scoped to one task and make commits small and meaningful.
- Do not commit unless the developer's workflow explicitly permits or requests it. If committing is part of the approved task workflow, commit only after verification and review.
- Never discard, reset, or overwrite unrelated user changes.
- Keep generated files, local databases, logs, `.env`, and other local artifacts out of commits unless explicitly required.
- Ensure migrations, source changes, and documentation changes are consistent and reviewable.
- If a task changes an approved contract, obtain approval and update all affected specs, task files, and relevant learning notes before proceeding.

## 6. Phase boundaries

This workflow does not expand the scope of `TEST.md`.

- **Phase 1:** Small, task-specific verification during implementation. Defined by `TEST.md`.
- **Phase 2:** A broader automated unit, integration, API, WebSocket, database, Redis, security, concurrency, and regression test programme. It is planned separately and is not a routine requirement for each Phase 1 task.
- **Phase 3:** Docker/runtime hardening, CI/CD, AWS deployment, observability, production verification, and load/failure testing, according to the approved V1 roadmap.

Do not pull Phase 2 or Phase 3 work into a task unless that task explicitly owns it.

## 7. Coding-agent prompt template

Use this for one task at a time. Replace the placeholders with the actual task content.

```text
We are implementing Relay V1 using the documented loop workflow.

Before changing code, read:
- PROJECT_SPEC.md
- ARCHITECTURE.md
- DATABASE.md
- API_SPEC.md
- WEBSOCKET_SPEC.md
- TEST.md
- LOOP_WORKFLOW.md
- AGENTS.md
- The selected task file: [TASK FILE]

Selected task: [TASK ID AND NAME]

First, do not implement yet.
1. Explain the concepts I need to understand for this task.
2. Inspect the relevant existing code and repository conventions.
3. Summarize the task goal, scope, exclusions, dependencies, and acceptance criteria.
4. Identify specification conflicts, ambiguities, and risks.
5. Propose the file-level implementation plan and task-specific Phase 1 Verification checks.
6. Wait for my explicit approval.

After approval:
1. Implement only this task.
2. Follow the documented architecture and contracts.
3. Explain important code, SQL, infrastructure, and security decisions as you work.
4. Run only applicable Phase 1 checks from TEST.md.
5. Report exact commands/actions and actual outcomes. Do not claim unrun checks passed.
6. Inspect persisted state or external behaviour where applicable.
7. Review the final diff for scope, correctness, and sensitive-data leaks.
8. Create/update docs/learning/[TASK ID].md using LOOP_WORKFLOW.md.
9. Report implementation, verification, learning, blockers, and acceptance status.
10. Stop and wait for my review and explicit acceptance. Do not start another task.
```

## 8. Non-negotiable rules

1. One task at a time.
2. Learn the necessary concepts before relying on generated implementation.
3. Plan and obtain approval before editing.
4. Follow the approved specifications; never silently change contracts.
5. Implement only the approved task scope.
6. Use `TEST.md` as the authority for Phase 1 verification.
7. Verify observable behaviour and state, not just that code compiles.
8. Report evidence honestly.
9. Maintain one learning record per task at `docs/learning/TASK-XXX.md`.
10. Review and obtain explicit developer acceptance before moving forward.
