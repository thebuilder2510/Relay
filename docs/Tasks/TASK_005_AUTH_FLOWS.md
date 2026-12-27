# TASK-005: Registration, Login and Signout

**Status:** Not started  
**Task type:** Phase 1 implementation  
**Learning record:** `docs/learning/TASK_005.md`

## Objective

Implement the approved signup, signin, and signout endpoints with the finalized phone-number, password, cookie, Origin/CSRF, proxy-trust, and Redis rate-limiting policies.

## Hard dependencies

- TASK-003: Express foundation, validated configuration, Origin/CSRF primitives, error handling, rate-limiter infrastructure, and smoke runner.
- TASK-004: Argon2id and JWT helpers.
- TASK-002: approved user schema and uniqueness constraints.

## Specification status

**All authentication policy decisions required by this task are finalized in `API_SPEC.md` and `ARCHITECTURE.md`. There is no outstanding pre-implementation policy blocker.** Implement the approved values below. If the actual repository or current canonical specifications materially differ, stop and report the precise conflict rather than inventing a new policy.

## Finalized authentication contract

### Phone number identity

- Account identity is an international E.164 phone number with a leading `+`.
- No country allowlist applies.
- Validate using a maintained phone-number parsing library; regex alone is insufficient.
- Reject invalid or impossible numbers and normalize to canonical E.164 before lookup/insert/rate-limit key construction.
- Do not accept ambiguous local-format numbers requiring inferred region context.

### Password policy

- Minimum length: 12 characters.
- Maximum length: 128 characters.
- Spaces and Unicode are allowed.
- No mandatory uppercase/lowercase/digit/symbol composition rules.
- Never trim, normalize, or otherwise modify a password before hashing or verification.
- Hash and verify with the Argon2id helpers from TASK-004.

### JWT and cookie

- JWT lifetime: `JWT_EXPIRES_IN=24h` by default. The value is configurable through validated configuration; the production default is 24 hours.
- No refresh-token flow in V1.
- Store the JWT in the HTTP-only cookie named `token`.
- Cookie attributes: `HttpOnly=true`, `Path=/`, `SameSite=Lax` by default, and `Secure=true` in production.
- If the deployment is cross-site and requires `SameSite=None`, `Secure` is mandatory and strict Origin/CSRF validation remains mandatory.
- Signout clears the cookie. It does not revoke an already-issued JWT or terminate already-open WebSocket connections in V1.

### Proxy trust and client IP

- `TRUST_PROXY=false` by default.
- Production must configure only the actual trusted proxy addresses/hops.
- Never blindly trust `X-Forwarded-For`.
- IP rate-limit identity must use the client IP resolved under the explicit Express proxy-trust configuration.

### Origin and CSRF

- Validate the `Origin` header against configured trusted frontend origins on state-changing cookie-authenticated requests.
- Reject absent or untrusted Origin for browser-cookie-authenticated state-changing requests unless an explicitly documented non-browser flow applies.
- CORS is not CSRF protection.
- Tests must send a configured allowed `Origin` and include rejected-Origin cases. Do not globally disable Origin/CSRF middleware.

## Requirements and scope

1. Implement `POST /api/v1/auth/signup` exactly as `API_SPEC.md` defines:
   - Validate/normalize the E.164 number.
   - Validate the password without modifying it.
   - Hash with Argon2id.
   - Create the user while relying on the database unique constraint as the final defense against concurrent duplicate numbers.
   - Return the approved safe user DTO and set the `token` cookie.
2. Implement `POST /api/v1/auth/signin`:
   - Normalize the number using the same function/policy as signup.
   - Verify the password using Argon2id without trimming it.
   - Return a generic invalid-credentials response to avoid account enumeration.
   - Set the `token` cookie on success.
3. Implement `POST /api/v1/auth/signout`:
   - Authentication is optional.
   - Clear the cookie using matching cookie attributes.
   - Return `204`.
   - The operation is idempotent and does not revoke existing JWTs or close sockets.
4. Document signup, signin, and signout in the existing Swagger/OpenAPI specification, including request schemas, response schemas, cookie behavior, status codes, and canonical error codes.
5. Apply independent Redis-backed signup limits:
   - 5 requests per client IP per 900 seconds.
   - 5 requests per normalized E.164 identifier per 900 seconds.
6. Apply independent Redis-backed signin limits:
   - 10 attempts per client IP per 900 seconds.
   - 10 attempts per normalized E.164 identifier per 900 seconds.
   - Do not reveal whether the account exists.
7. Apply the general authenticated HTTP mutation limits to signout only when the request has a valid authenticated session:
   - 60 requests per authenticated user per 60 seconds.
   - 120 requests per client IP per 60 seconds.
   - Signout has no separate additional counter.
8. Exceeding either applicable rate-limit dimension returns `429 RATE_LIMITED` with a retry hint. Redis unavailability fails closed with `503 DEPENDENCY_UNAVAILABLE`.
9. Apply Origin/CSRF protections to cookie-authenticated state-changing requests.
10. Use the Argon2id/JWT helpers from TASK-004. Do not duplicate cryptographic logic in controllers or services.
11. Extend the existing `scripts/smoke.js` with auth happy-path and rejection checks. Use unique test identities and clean up only resources created by that smoke run.

## Acceptance criteria

- [ ] Signup creates a valid user with a canonical E.164 identifier and Argon2id password hash.
- [ ] Invalid/impossible phone numbers and passwords outside 12–128 characters are rejected.
- [ ] Passwords containing spaces and Unicode are handled without trimming or modification.
- [ ] Signin succeeds for valid credentials and returns a generic failure for invalid credentials.
- [ ] Signup/signin set the approved HTTP-only cookie with the configured attributes.
- [ ] Signout clears the cookie and returns `204`; it does not claim to revoke issued JWTs or close existing sockets.
- [ ] Canonical errors are returned for invalid input and duplicate identifiers.
- [ ] Signup/signin rate limits match the approved independent IP and identifier dimensions/windows.
- [ ] Authenticated signout is subject to the general authenticated mutation limits; no separate signout counter exists.
- [ ] Origin/CSRF checks accept configured trusted origins and reject untrusted origins.
- [ ] Redis rate-limit failure returns `503 DEPENDENCY_UNAVAILABLE`.
- [ ] IP identity respects `TRUST_PROXY=false` by default and explicit production proxy configuration.
- [ ] Swagger/OpenAPI documents all three auth endpoints.
- [ ] The cumulative smoke script covers auth success and rejection paths.

## Plan-first gate

Before changing code, the agent must:

1. Inspect the approved specifications and current repository state.
2. Confirm this task agrees with those specifications.
3. Present concrete acceptance criteria and an implementation plan.
4. Identify expected files, API/database/security effects, and risks.
5. Wait for explicit developer approval before implementation.

If repository state or approved specifications contradict this task, do not guess or silently modify specifications. Explain the conflict and propose the smallest correction.

## Mandatory Phase 1 verification

Keep verification minimal and derived from this task's acceptance criteria:

- Run relevant syntax/import/startup checks.
- Verify signup, signin, and signout happy paths.
- Verify invalid phone/password, duplicate signup, and generic invalid-credentials behavior.
- Verify an allowed Origin succeeds and a rejected Origin is denied.
- Verify signup/signin limits and authenticated signout limits at their configured boundaries using isolated test configuration or safe test counters.
- Verify Redis unavailability returns `503` for required rate-limited operations.
- Run relevant existing checks using `npm run smoke`.
- Record exact commands and actual results in `docs/learning/TASK_005.md`.
- Do not add a separate persistent smoke script or comprehensive automated test suite.

The only cumulative smoke entry point is `npm run smoke`, backed by `scripts/smoke.js`. Extend this existing script; do not create a second runner.

## Explicit exclusions

- Do not defer rate limiting or Origin/CSRF enforcement.
- Do not add refresh-token endpoints or claim signout revokes existing JWTs.
- Do not invent phone-number regions, password composition rules, rate-limit thresholds, or proxy-trust defaults.
- Do not expose account existence through signin errors.
- Do not weaken Origin/CSRF protections to make tests pass.

## Definition of done

- [ ] Implementation matches approved specifications.
- [ ] Acceptance criteria are verified with actual commands/results.
- [ ] Existing cumulative smoke checks pass.
- [ ] Diff is reviewed for unrelated changes and scope expansion.
- [ ] `docs/learning/TASK_005.md` records actual implementation and verification.
- [ ] Limitations, skipped checks, and unresolved issues are reported honestly.
- [ ] Developer reviews and explicitly accepts the task.

The agent may report the task as ready for developer review. Only the developer can mark it accepted.
