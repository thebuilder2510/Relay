# TASK-004: Authentication Foundation

**Status:** Not started  
**Task type:** Phase 1 implementation  
**Learning record:** `docs/learning/TASK_004.md`

## Objective

Implement reusable password hashing, JWT issuance/verification, HTTP authentication middleware, and WebSocket token-verification helpers.

## Hard dependencies

- TASK-002: user schema and database constraints.
- TASK-003: validated configuration, shared infrastructure, and error handling.

## Requirements and scope

1. Implement Argon2id password hashing and verification using the approved parameters from `ARCHITECTURE.md`:
   - `ARGON2_MEMORY_KB=19456`
   - `ARGON2_TIME_COST=2`
   - `ARGON2_PARALLELISM=1`
   Keep these values configurable through validated environment configuration. Benchmarking/tuning for deployment hardware is a later operational concern; do not silently change the approved V1 defaults.
2. Treat the normalized international E.164 phone number as the account identifier. Phone-number validation/normalization is performed by the auth-flow feature in TASK-005 using a maintained phone-number parsing library; this task must not create a competing normalization policy.
3. Implement JWT signing and verification with a configurable lifetime:
   - Environment variable: `JWT_EXPIRES_IN`.
   - V1 default: `24h`.
   - Production default remains 24 hours.
   - The setting must be validated and used consistently when issuing tokens.
4. Implement HTTP authentication middleware that verifies the JWT from the approved HTTP-only `token` cookie, rejects missing/malformed/invalid/expired tokens, and attaches a trusted authenticated-user context.
5. Provide reusable WebSocket token-verification helpers. WebSocket upgrade authentication and connection management are implemented in TASK-008.
6. Expose the verified JWT expiry (`exp`) to the caller so TASK-008 can store it in WebSocket connection state and close the socket at expiry using close code `4001` and reason `AUTH_EXPIRED`.
7. Keep JWT secrets and all security-sensitive values in validated configuration. Never log token values or secrets.
8. Do not implement refresh-token issuance, rotation, or refresh endpoints in V1.
9. Do not implement signup/signin/signout endpoints in this task; TASK-005 owns those flows.

## Acceptance criteria

- [ ] Password hashes verify correctly using Argon2id.
- [ ] Invalid, malformed, and expired tokens are rejected.
- [ ] Valid tokens resolve the correct user identity.
- [ ] JWT lifetime is configurable through `JWT_EXPIRES_IN` and defaults to `24h`.
- [ ] Verified JWT expiry is available to WebSocket connection state.
- [ ] HTTP and WebSocket layers can reuse the same verification helpers.
- [ ] Secrets are loaded from validated configuration and are not logged.
- [ ] No refresh-token flow is introduced.

## Plan-first gate

Before changing code, the agent must:

1. Inspect the approved specifications and current repository state.
2. Confirm this task agrees with those specifications.
3. Present concrete acceptance criteria and an implementation plan.
4. Identify expected files, authentication/security effects, and risks.
5. Wait for explicit developer approval before implementation.

If repository state or approved specifications contradict this task, do not guess or silently modify specifications. Explain the conflict and propose the smallest correction.

## Mandatory Phase 1 verification

Keep verification minimal and derived from this task's acceptance criteria:

- Run relevant syntax/import/startup checks.
- Verify an Argon2id hash can be created and verified, and an incorrect password fails verification.
- Verify a valid JWT succeeds and malformed, invalid-signature, and expired JWTs are rejected.
- Verify the default JWT expiry is 24 hours and a test-only override is honored.
- Run relevant existing checks using `npm run smoke`.
- Run infrastructure checks only when infrastructure changes.
- Record exact commands and actual results in `docs/learning/TASK_004.md`.
- Do not add a separate persistent smoke script or comprehensive automated test suite.

The only cumulative smoke entry point is `npm run smoke`, backed by `scripts/smoke.js`. Extend it when this task introduces stable behavior worth checking. If the script is not present because TASK-003 has not been completed, record the check as **Not available yet** rather than invoking a nonexistent command.

## Explicit exclusions

- Do not implement registration, login, or signout endpoints here.
- Do not add a refresh-token flow.
- Do not create a separate WebSocket authentication implementation with divergent JWT rules.
- Do not change the approved V1 JWT lifetime from 24 hours.

## Definition of done

- [ ] Implementation matches approved specifications.
- [ ] Acceptance criteria are verified with actual commands/results.
- [ ] Existing cumulative smoke checks pass, where applicable.
- [ ] Diff is reviewed for unrelated changes and scope expansion.
- [ ] `docs/learning/TASK_004.md` records actual implementation and verification.
- [ ] Limitations, skipped checks, and unresolved issues are reported honestly.
- [ ] Developer reviews and explicitly accepts the task.

The agent may report the task as ready for developer review. Only the developer can mark it accepted.
