# TASK-006: User Read Endpoints

**Status:** Not started  
**Task type:** Phase 1 implementation  
**Learning record:** `docs/learning/TASK_006.md`

## Objective

Implement the authenticated current-user endpoint and the user-directory read endpoint exactly as defined in `API_SPEC.md`. Do not create a profile subsystem or expose unapproved user fields.

## Hard dependencies

- TASK-005: completed authentication flows and authenticated-user context.

## Requirements and scope

1. Implement `GET /api/v1/auth/me`:
   - Require valid cookie authentication.
   - Resolve the authenticated user from trusted JWT identity, then load the current user from PostgreSQL.
   - Return the approved DTO: `id`, `name`, and normalized E.164 `number`.
   - Return `404 NOT_FOUND` if the authenticated account no longer exists.
2. Implement `GET /api/v1/users?limit=50&cursor=<opaque-cursor>&search=<optional-query>`:
   - Require authentication.
   - Exclude the authenticated user.
   - Return only approved public fields: `id`, `name`, and `number`.
   - Never return password hashes or internal database fields.
   - Apply search filters before the cursor predicate.
   - Use keyset pagination ordered by `(created_at, id)`, default limit `50`, minimum `1`, maximum `100`.
   - Return `page: { limit, nextCursor }`; `nextCursor` is `null` when there is no next page.
3. Preserve timestamp precision in the user-directory cursor:
   - Build the cursor timestamp in SQL using the exact UTC timestamp text with six fractional digits.
   - Do not construct cursor timestamps from JavaScript `Date` or `toISOString()`.
   - Encode the exact SQL-produced timestamp string and user UUID in an opaque base64url cursor.
   - Validate and safely reject malformed cursors.
4. Follow the modular-monolith boundaries: routes → controller → service → repository. Routes/controllers must not issue SQL.
5. Document both endpoints in the existing Swagger/OpenAPI specification, including authentication, query parameters, DTOs, pagination, and canonical error codes.
6. Extend the existing `scripts/smoke.js`; do not create another smoke runner.

## Acceptance criteria

- [ ] `GET /api/v1/auth/me` returns the approved current-user DTO.
- [ ] Missing/invalid authentication is rejected with the canonical `401 UNAUTHENTICATED` response.
- [ ] Deleted/missing authenticated user returns `404 NOT_FOUND`.
- [ ] `GET /api/v1/users` requires authentication and excludes the caller.
- [ ] Directory output contains only `id`, `name`, and `number`.
- [ ] Default/minimum/maximum limits are 50/1/100.
- [ ] Search is applied before cursor pagination.
- [ ] Cursor ordering is stable on `(created_at, id)` and preserves PostgreSQL microseconds.
- [ ] Malformed cursor and invalid limit produce `400 VALIDATION_ERROR`.
- [ ] Swagger/OpenAPI documents both endpoints.
- [ ] Cumulative smoke checks cover authenticated and unauthenticated paths, DTO field safety, and pagination.

## Plan-first gate

Before changing code, the agent must:

1. Inspect the approved specifications and current repository state.
2. Confirm this task agrees with those specifications.
3. Present concrete acceptance criteria and an implementation plan.
4. Identify expected files, API/database effects, and risks.
5. Wait for explicit developer approval before implementation.

If repository state or approved specifications contradict this task, do not guess or silently modify specifications. Explain the conflict and propose the smallest correction.

## Mandatory Phase 1 verification

Keep verification minimal and derived from this task's acceptance criteria:

- Run relevant syntax/import/startup checks.
- Verify current-user success, unauthenticated rejection, and missing-account behavior where safely reproducible.
- Verify directory pagination with at least two pages, exclusion of the caller, approved DTO fields, and search-before-pagination behavior.
- Verify cursor ordering with microsecond-separated timestamps and timestamp ties if test fixtures can safely represent them.
- Run the existing `npm run smoke`.
- Record exact commands and actual results in `docs/learning/TASK_006.md`.
- Do not add a separate persistent smoke script or comprehensive automated test suite.

The only cumulative smoke entry point is `npm run smoke`, backed by `scripts/smoke.js`. Extend that existing script.

## Explicit exclusions

- Do not create profile tables, profile fields, avatar fields, or other unapproved user properties.
- Do not return password hashes or internal fields.
- Do not implement unbounded user-directory listing.
- Do not invent additional filters or visibility rules beyond `API_SPEC.md`.
- Do not introduce a separate pagination convention from the approved `(created_at, id)` cursor.

## Definition of done

- [ ] Implementation matches approved specifications.
- [ ] Acceptance criteria are verified with actual commands/results.
- [ ] Existing cumulative smoke checks pass.
- [ ] Diff is reviewed for unrelated changes and scope expansion.
- [ ] `docs/learning/TASK_006.md` records actual implementation and verification.
- [ ] Limitations, skipped checks, and unresolved issues are reported honestly.
- [ ] Developer reviews and explicitly accepts the task.

The agent may report the task as ready for developer review. Only the developer can mark it accepted.
