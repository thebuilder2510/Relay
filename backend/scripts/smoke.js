import http from 'http';
import jwt from 'jsonwebtoken';

// Ensure test environment before importing app
process.env.NODE_ENV = 'test';
process.env.PORT = process.env.PORT || '3099';

const { app } = await import('../src/app.js');
const { pool } = await import('../src/config/db.js');
const { redis } = await import('../src/config/redis.js');
const { hashPassword, verifyPassword } = await import('../src/core/utils/password.js');
const { signToken, verifyToken, extractTokenFromCookie } = await import('../src/core/utils/jwt.js');
const { DUMMY_ARGON2_HASH, DUMMY_ARGON2_PASSWORD } = await import('../src/modules/auth/service.js');
const { hashRateLimitIdentifier } = await import('../src/modules/auth/routes.js');
const { decodeCursor } = await import('../src/core/utils/pagination.js');
const { env } = await import('../src/config/env.js');

const BASE_URL = `http://127.0.0.1:${process.env.PORT}`;
let server;

function assert(condition, message) {
  if (!condition) {
    console.error(`[FAIL] ${message}`);
    throw new Error(message);
  }
  console.log(`[PASS] ${message}`);
}

async function fetchJson(path, options = {}) {
  const url = `${BASE_URL}${path}`;
  const res = await fetch(url, options);
  let data = null;
  const contentType = res.headers.get('content-type') || '';
  if (contentType.includes('application/json')) {
    data = await res.json();
  } else {
    data = await res.text();
  }
  return { status: res.status, headers: res.headers, data };
}

async function runSmokeTests() {
  console.log('--- Starting Relay V1 Cumulative Smoke Tests ---');

  // Connect Redis and clear isolated test rate-limit keys for reproducible runs
  await redis.connect().catch(() => {});
  const initialKeys = await redis.keys('relay:ratelimit:*');
  if (initialKeys.length > 0) await redis.del(...initialKeys);

  // Start ephemeral HTTP server
  server = http.createServer(app);
  await new Promise((resolve) => server.listen(process.env.PORT, resolve));
  console.log(`[smoke] Test server listening on ${BASE_URL}`);

  try {
    // ---------------------------------------------------------
    // 1. Health & Documentation Checks (from TASK-003)
    // ---------------------------------------------------------
    const live = await fetchJson('/health/live');
    assert(live.status === 200, 'GET /health/live returns HTTP 200');
    assert(live.data.status === 'ok', 'GET /health/live reports status: ok');

    const ready = await fetchJson('/health/ready');
    assert(ready.status === 200, 'GET /health/ready returns HTTP 200');
    assert(ready.data.status === 'ready', 'GET /health/ready reports status: ready');

    const docs = await fetchJson('/api/docs/');
    assert(docs.status === 200, 'GET /api/docs/ returns HTTP 200 (Swagger UI reachable)');

    // ---------------------------------------------------------
    // 2. Origin / CSRF Middleware Validation (from TASK-003)
    // ---------------------------------------------------------
    const validOrigin = await fetchJson('/api/v1/test/mutation', {
      method: 'POST',
      headers: {
        'Origin': 'http://localhost:5173',
        'Content-Type': 'application/json',
      },
    });
    assert(validOrigin.status === 200, 'POST /api/v1/test/mutation with valid Origin returns HTTP 200');

    const untrustedOrigin = await fetchJson('/api/v1/test/mutation', {
      method: 'POST',
      headers: {
        'Origin': 'http://untrusted-site.com',
        'Content-Type': 'application/json',
      },
    });
    assert(untrustedOrigin.status === 403, 'POST /api/v1/test/mutation with untrusted Origin returns HTTP 403');
    assert(untrustedOrigin.data.error.code === 'FORBIDDEN', 'Untrusted Origin error code is FORBIDDEN');

    const missingOrigin = await fetchJson('/api/v1/test/mutation', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
    });
    assert(missingOrigin.status === 403, 'POST /api/v1/test/mutation with missing Origin returns HTTP 403');
    assert(missingOrigin.data.error.code === 'FORBIDDEN', 'Missing Origin error code is FORBIDDEN');

    // ---------------------------------------------------------
    // 3. Rate Limiter Positive Threshold Verification (from TASK-003)
    // ---------------------------------------------------------
    const r1 = await fetchJson('/api/v1/test/rate-limit');
    assert(r1.status === 200, 'Rate limit check 1 returns HTTP 200');
    const r2 = await fetchJson('/api/v1/test/rate-limit');
    assert(r2.status === 200, 'Rate limit check 2 returns HTTP 200');
    const r3 = await fetchJson('/api/v1/test/rate-limit');
    assert(r3.status === 200, 'Rate limit check 3 returns HTTP 200');

    const r4 = await fetchJson('/api/v1/test/rate-limit');
    assert(r4.status === 429, 'Rate limit check 4 returns HTTP 429 (exceeded threshold)');
    assert(r4.data.error.code === 'RATE_LIMITED', 'Exceeded limit error code is RATE_LIMITED');
    assert(r4.headers.has('retry-after'), 'Exceeded limit response sets Retry-After header');

    // ---------------------------------------------------------
    // 4. Argon2id Password Hashing & Failure Behavior (TASK-004)
    // ---------------------------------------------------------
    const samplePassword = 'secure password with unicode 🚀 & spaces';
    const hash = await hashPassword(samplePassword);
    assert(hash.startsWith('$argon2id$'), 'Argon2id hash uses $argon2id$ variant');

    const isMatch = await verifyPassword(hash, samplePassword);
    assert(isMatch === true, 'verifyPassword returns true for correct password');

    const isWrongMatch = await verifyPassword(hash, 'wrong-password-attempt');
    assert(isWrongMatch === false, 'verifyPassword returns false for incorrect password');

    const isMalformedHash = await verifyPassword('not-a-valid-argon2-hash-string', samplePassword);
    assert(isMalformedHash === false, 'verifyPassword returns false safely on malformed hash');

    // ---------------------------------------------------------
    // 5. JWT Signing, Expiration & Rejection Matrix (TASK-004)
    // ---------------------------------------------------------
    const testUserId = '11111111-2222-3333-4444-555555555555';
    const validToken = signToken(testUserId);
    const decoded = verifyToken(validToken);
    assert(decoded.userId === testUserId, 'verifyToken resolves correct user ID from sub claim');
    assert(decoded.exp - decoded.iat === 86400, 'JWT lifetime is 24 hours (86,400 seconds) by default');

    // A. Incorrect secret
    const wrongSecretToken = jwt.sign({ sub: testUserId }, 'wrong-secret-key-at-least-32-chars-long', { algorithm: 'HS256' });
    let wrongSecretRejected = false;
    try {
      verifyToken(wrongSecretToken);
    } catch (err) {
      assert(err.statusCode === 401 && err.code === 'UNAUTHENTICATED', 'Token with wrong secret rejected with 401 UNAUTHENTICATED');
      assert(err.message === 'Invalid or expired token', 'Wrong secret returns uniform error message');
      wrongSecretRejected = true;
    }
    assert(wrongSecretRejected, 'Wrong secret threw expected error');

    // B. Unsupported algorithm (none or HS512)
    const noneAlgToken = jwt.sign({ sub: testUserId }, '', { algorithm: 'none' });
    let noneAlgRejected = false;
    try {
      verifyToken(noneAlgToken);
    } catch (err) {
      assert(err.statusCode === 401 && err.code === 'UNAUTHENTICATED', 'Token with unsupported algorithm (none) rejected with 401');
      noneAlgRejected = true;
    }
    assert(noneAlgRejected, 'Unsupported algorithm rejected');

    // C. Missing sub claim
    const missingSubToken = jwt.sign({ data: 'no-sub' }, env.JWT_SECRET, { algorithm: 'HS256' });
    let missingSubRejected = false;
    try {
      verifyToken(missingSubToken);
    } catch (err) {
      assert(err.statusCode === 401 && err.code === 'UNAUTHENTICATED', 'Token with missing sub claim rejected with 401');
      missingSubRejected = true;
    }
    assert(missingSubRejected, 'Missing sub claim rejected');

    // D. Expired token
    const expiredToken = signToken(testUserId, '-1s');
    let expiredRejected = false;
    try {
      verifyToken(expiredToken);
    } catch (err) {
      assert(err.statusCode === 401 && err.code === 'UNAUTHENTICATED', 'Expired token rejected with 401 UNAUTHENTICATED');
      assert(err.message === 'Invalid or expired token', 'Expired token returns uniform error message');
      expiredRejected = true;
    }
    assert(expiredRejected, 'Expired token rejected');

    // E. Malformed token string
    let malformedRejected = false;
    try {
      verifyToken('malformed.token.string');
    } catch (err) {
      assert(err.statusCode === 401 && err.code === 'UNAUTHENTICATED', 'Malformed token rejected with 401 UNAUTHENTICATED');
      malformedRejected = true;
    }
    assert(malformedRejected, 'Malformed token rejected');

    // ---------------------------------------------------------
    // 6. Cookie Extraction & Duplicate Rejection (TASK-004)
    // ---------------------------------------------------------
    const singleCookie = extractTokenFromCookie('token=sample_token_value; path=/');
    assert(singleCookie === 'sample_token_value', 'extractTokenFromCookie extracts single token value');

    const noCookie = extractTokenFromCookie('other=123; session=abc');
    assert(noCookie === null, 'extractTokenFromCookie returns null when token cookie is absent');

    let duplicateCookieRejected = false;
    try {
      extractTokenFromCookie('token=first_val; token=second_val');
    } catch (err) {
      assert(err.statusCode === 401 && err.code === 'UNAUTHENTICATED', 'Duplicate token cookies rejected with 401 UNAUTHENTICATED');
      duplicateCookieRejected = true;
    }
    assert(duplicateCookieRejected, 'Duplicate token cookies rejected');

    // ---------------------------------------------------------
    // 7. HTTP Authentication Middleware via Test Route (TASK-004)
    // ---------------------------------------------------------
    // A. Missing cookie
    const noAuthRes = await fetchJson('/api/v1/test/auth-protected');
    assert(noAuthRes.status === 401, 'Protected route without Cookie header returns HTTP 401');
    assert(noAuthRes.data.error.code === 'UNAUTHENTICATED', 'Missing cookie code is UNAUTHENTICATED');
    assert(noAuthRes.data.error.message === 'Authentication required', 'Missing cookie message is "Authentication required"');

    // B. Invalid cookie
    const invalidAuthRes = await fetchJson('/api/v1/test/auth-protected', {
      headers: { Cookie: 'token=invalid.jwt.token' },
    });
    assert(invalidAuthRes.status === 401, 'Protected route with invalid cookie returns HTTP 401');
    assert(invalidAuthRes.data.error.code === 'UNAUTHENTICATED', 'Invalid cookie code is UNAUTHENTICATED');

    // C. Duplicate cookie header
    const dupAuthRes = await fetchJson('/api/v1/test/auth-protected', {
      headers: { Cookie: `token=${validToken}; token=another_token` },
    });
    assert(dupAuthRes.status === 401, 'Protected route with duplicate token cookies returns HTTP 401');
    assert(dupAuthRes.data.error.code === 'UNAUTHENTICATED', 'Duplicate cookies code is UNAUTHENTICATED');

    // D. Valid cookie
    const validAuthRes = await fetchJson('/api/v1/test/auth-protected', {
      headers: { Cookie: `token=${validToken}` },
    });
    assert(validAuthRes.status === 200, 'Protected route with valid cookie returns HTTP 200');
    assert(validAuthRes.data.user.id === testUserId, 'Protected route resolves authenticated user context');
    assert(typeof validAuthRes.data.tokenExp === 'number', 'Protected route exposes verified tokenExp');

    // ---------------------------------------------------------
    // 8. Auth Flows (TASK-005)
    // ---------------------------------------------------------

    // A. Dummy Argon2 Hash Validity
    const dummyHashValid = await verifyPassword(DUMMY_ARGON2_HASH, DUMMY_ARGON2_PASSWORD);
    assert(dummyHashValid === true, 'Static dummy Argon2 hash verifies successfully with test password');

    // B. Origin / CSRF Enforcement on Auth Routes
    const missingOriginSignup = await fetchJson('/api/v1/auth/signup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Bob', number: '+14155552671', password: 'valid-password-123' }),
    });
    assert(missingOriginSignup.status === 403, 'POST /api/v1/auth/signup without Origin returns HTTP 403');
    assert(missingOriginSignup.data.error.code === 'FORBIDDEN', 'Missing Origin error code is FORBIDDEN');

    const untrustedOriginSignup = await fetchJson('/api/v1/auth/signup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: 'http://malicious-site.com' },
      body: JSON.stringify({ name: 'Bob', number: '+14155552671', password: 'valid-password-123' }),
    });
    assert(untrustedOriginSignup.status === 403, 'POST /api/v1/auth/signup with untrusted Origin returns HTTP 403');

    // C. Phone Number Validation
    const ALLOWED_ORIGIN = 'http://localhost:5173';
    const noPlusPhone = await fetchJson('/api/v1/auth/signup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: ALLOWED_ORIGIN },
      body: JSON.stringify({ name: 'Bob', number: '4155552671', password: 'valid-password-123' }),
    });
    assert(noPlusPhone.status === 400, 'Phone without leading + rejected with HTTP 400');
    assert(noPlusPhone.data.error.code === 'VALIDATION_ERROR', 'Phone without leading + code is VALIDATION_ERROR');

    const impossiblePhone = await fetchJson('/api/v1/auth/signup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: ALLOWED_ORIGIN },
      body: JSON.stringify({ name: 'Bob', number: '+9991234567', password: 'valid-password-123' }),
    });
    assert(impossiblePhone.status === 400, 'Impossible phone number rejected with HTTP 400');

    // D. Password Code-Point Policy (11 code points rejected; 12 accepted; no trimming)
    const shortEmojiPassword = '🚀'.repeat(11); // 11 Unicode code points (22 UTF-16 units)
    assert([...shortEmojiPassword].length === 11, 'Short emoji string has exactly 11 code points');
    const shortPassRes = await fetchJson('/api/v1/auth/signup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: ALLOWED_ORIGIN },
      body: JSON.stringify({ name: 'Bob', number: '+14155552671', password: shortEmojiPassword }),
    });
    assert(shortPassRes.status === 400, 'Password with 11 Unicode code points rejected with HTTP 400');

    // Signin with password < 12 code points rejected before Argon2
    const shortSigninPass = await fetchJson('/api/v1/auth/signin', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: ALLOWED_ORIGIN },
      body: JSON.stringify({ number: '+14155552671', password: 'short' }),
    });
    assert(shortSigninPass.status === 400, 'Signin with password < 12 code points rejected with HTTP 400 VALIDATION_ERROR');

    // E. Signup Happy Path with Raw Unicode & Spaces
    const testPhone = '+1415555' + Math.floor(1000 + Math.random() * 9000);
    const rawPassword = '  raw pass🚀word123  '; // 19 code points, with spaces and emoji
    const validSignupRes = await fetchJson('/api/v1/auth/signup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: ALLOWED_ORIGIN },
      body: JSON.stringify({ name: '  Alice Smoke  ', number: testPhone, password: rawPassword }),
    });
    assert(validSignupRes.status === 201, 'Valid signup returns HTTP 201 Created');
    assert(validSignupRes.data.user.name === 'Alice Smoke', 'User name is trimmed');
    assert(validSignupRes.data.user.number === testPhone, 'User phone is canonical E.164');
    assert(typeof validSignupRes.data.user.id === 'string', 'User ID is returned');
    assert(validSignupRes.data.user.password_hash === undefined, 'password_hash excluded from user DTO');
    assert(validSignupRes.data.user.created_at === undefined, 'created_at excluded from user DTO');

    const setCookieHeader = validSignupRes.headers.get('set-cookie') || '';
    assert(setCookieHeader.includes('token='), 'Signup response sets token cookie');
    assert(setCookieHeader.includes('HttpOnly'), 'token cookie has HttpOnly');
    assert(setCookieHeader.includes('Path=/'), 'token cookie has Path=/');

    // Extract token for subsequent checks
    const tokenMatch = setCookieHeader.match(/token=([^;]+)/);
    const signupToken = tokenMatch ? tokenMatch[1] : null;
    assert(signupToken !== null, 'Signup issued a valid token string');

    // F. Duplicate Phone Number Rejection
    const dupSignupRes = await fetchJson('/api/v1/auth/signup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: ALLOWED_ORIGIN },
      body: JSON.stringify({ name: 'Alice Clone', number: testPhone, password: rawPassword }),
    });
    assert(dupSignupRes.status === 409, 'Duplicate phone signup returns HTTP 409 Conflict');
    assert(dupSignupRes.data.error.code === 'CONFLICT', 'Duplicate phone code is CONFLICT');
    assert(dupSignupRes.data.error.message === 'Phone number is already registered', 'Duplicate phone message is specific');

    // Confirm that the 3 prior invalid signup requests consumed the IP rate-limit bucket
    // (This 6th request from 127.0.0.1 must hit the 5 req/900s IP threshold)
    const ipRateLimitedSignup = await fetchJson('/api/v1/auth/signup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: ALLOWED_ORIGIN },
      body: JSON.stringify({ name: 'Rate Limited', number: '+14155557777', password: 'valid-password-123' }),
    });
    assert(ipRateLimitedSignup.status === 429, '6th signup from same IP returns HTTP 429 (proving invalid requests consume IP bucket)');
    assert(ipRateLimitedSignup.data.error.code === 'RATE_LIMITED', 'Exceeded signup limit error code is RATE_LIMITED');
    assert(ipRateLimitedSignup.headers.has('retry-after'), 'Exceeded signup limit response has Retry-After header');

    // G. Signin Anti-Enumeration: Non-Existent User vs Incorrect Password
    const nonExistentSignin = await fetchJson('/api/v1/auth/signin', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: ALLOWED_ORIGIN },
      body: JSON.stringify({ number: '+14155559999', password: 'some-random-password-123' }),
    });
    assert(nonExistentSignin.status === 401, 'Signin with non-existent phone returns HTTP 401');
    assert(nonExistentSignin.data.error.code === 'UNAUTHENTICATED', 'Non-existent user code is UNAUTHENTICATED');
    assert(nonExistentSignin.data.error.message === 'Invalid phone number or password', 'Non-existent user message is generic');

    const wrongPassSignin = await fetchJson('/api/v1/auth/signin', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: ALLOWED_ORIGIN },
      body: JSON.stringify({ number: testPhone, password: 'wrong-password-at-least-12-chars' }),
    });
    assert(wrongPassSignin.status === 401, 'Signin with wrong password returns HTTP 401');
    assert(wrongPassSignin.data.error.code === 'UNAUTHENTICATED', 'Wrong password code is UNAUTHENTICATED');
    assert(wrongPassSignin.data.error.message === 'Invalid phone number or password', 'Wrong password message is identical generic string');

    // H. Signin Happy Path with Raw Password
    const validSigninRes = await fetchJson('/api/v1/auth/signin', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: ALLOWED_ORIGIN },
      body: JSON.stringify({ number: testPhone, password: rawPassword }),
    });
    assert(validSigninRes.status === 200, 'Valid signin returns HTTP 200 OK');
    assert(validSigninRes.data.user.id === validSignupRes.data.user.id, 'Signin returns matching user ID');
    const signinSetCookie = validSigninRes.headers.get('set-cookie') || '';
    assert(signinSetCookie.includes('token='), 'Signin response sets token cookie');

    // I. Signout Behavior
    // 1. Authenticated signout
    const authSignoutRes = await fetchJson('/api/v1/auth/signout', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: ALLOWED_ORIGIN,
        Cookie: `token=${signupToken}`,
      },
    });
    assert(authSignoutRes.status === 204, 'Authenticated signout returns HTTP 204 No Content');
    const signoutCookieHeader = authSignoutRes.headers.get('set-cookie') || '';
    assert(signoutCookieHeader.includes('token=;') || signoutCookieHeader.includes('Expires=Thu, 01 Jan 1970'), 'Signout clears token cookie');

    // 2. Unauthenticated signout (missing token)
    const unauthSignoutRes = await fetchJson('/api/v1/auth/signout', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: ALLOWED_ORIGIN,
      },
    });
    assert(unauthSignoutRes.status === 204, 'Unauthenticated signout returns HTTP 204 No Content (idempotent)');

    // J. Rate-Limit Identifier Privacy (No raw phone numbers in Redis keys)
    const hmacHex = hashRateLimitIdentifier(testPhone);
    assert(typeof hmacHex === 'string' && hmacHex.length === 64, 'hashRateLimitIdentifier returns 64-char hex HMAC');

    const redisKeys = await redis.keys('relay:ratelimit:*');
    for (const key of redisKeys) {
      assert(!key.includes(testPhone), `Redis key "${key}" does not contain raw phone number`);
    }

    // Cleanup created test user
    await pool.query('DELETE FROM users WHERE number = $1', [testPhone]);
    console.log(`[smoke] Cleaned up test user ${testPhone}`);

    // ---------------------------------------------------------
    // 9. User Read Endpoints (TASK-006)
    // ---------------------------------------------------------

    // A. GET /api/v1/auth/me
    // 1. Unauthenticated
    const unauthMe = await fetchJson('/api/v1/auth/me');
    assert(unauthMe.status === 401, 'GET /api/v1/auth/me without cookie returns HTTP 401');
    assert(unauthMe.data.error.code === 'UNAUTHENTICATED', 'Missing auth error code is UNAUTHENTICATED');

    // 2. Authenticated with existing user
    const meUserPhone = '+14155551001';
    const meInsert = await pool.query(
      "INSERT INTO users (name, number, password_hash) VALUES ('Me User', $1, 'hash') RETURNING id",
      [meUserPhone]
    );
    assert(meInsert.rows.length === 1, 'Me test user created');
    const meUserId = meInsert.rows[0].id;
    const meToken = signToken(meUserId);

    const authMeRes = await fetchJson('/api/v1/auth/me', {
      headers: { Cookie: `token=${meToken}` },
    });
    assert(authMeRes.status === 200, 'GET /api/v1/auth/me returns HTTP 200');
    assert(authMeRes.data.user.id === meUserId, 'GET /api/v1/auth/me returns correct user ID');
    assert(authMeRes.data.user.name === 'Me User', 'GET /api/v1/auth/me returns correct user name');
    assert(authMeRes.data.user.number === meUserPhone, 'GET /api/v1/auth/me returns normalized phone number');
    assert(authMeRes.data.user.password_hash === undefined, 'GET /api/v1/auth/me excludes password_hash');

    // 3. Authenticated token for non-existent/deleted user
    const deletedUserToken = signToken('99999999-9999-4999-8999-999999999999');
    const missingMeRes = await fetchJson('/api/v1/auth/me', {
      headers: { Cookie: `token=${deletedUserToken}` },
    });
    assert(missingMeRes.status === 404, 'GET /api/v1/auth/me for non-existent user returns HTTP 404 NOT_FOUND');
    assert(missingMeRes.data.error.code === 'NOT_FOUND', 'Missing user error code is NOT_FOUND');

    // B. GET /api/v1/users (User Directory)
    // 1. Unauthenticated
    const unauthUsers = await fetchJson('/api/v1/users');
    assert(unauthUsers.status === 401, 'GET /api/v1/users without cookie returns HTTP 401');

    // 2. Caller exclusion & field whitelist: create test directory users
    const dirPhone1 = '+14155551002';
    const dirPhone2 = '+14155551003';
    const dirPhone3 = '+14155551004';
    await pool.query(
      "INSERT INTO users (name, number, password_hash) VALUES ('Alpha Directory User', $1, 'hash'), ('Beta Directory User', $2, 'hash'), ('Charlie Directory User', $3, 'hash')",
      [dirPhone1, dirPhone2, dirPhone3]
    );

    const listRes = await fetchJson('/api/v1/users', {
      headers: { Cookie: `token=${meToken}` },
    });
    assert(listRes.status === 200, 'GET /api/v1/users returns HTTP 200');
    assert(Array.isArray(listRes.data.users), 'Directory returns users array');
    assert(typeof listRes.data.page === 'object', 'Directory returns page metadata');
    assert(listRes.data.page.limit === 50, 'Default page limit is 50');

    // Verify caller is excluded
    const callerFound = listRes.data.users.some((u) => u.id === meUserId);
    assert(!callerFound, 'Authenticated caller is excluded from user directory');

    // Verify field whitelist: strictly { id, name }, never number, password_hash, or created_at
    for (const u of listRes.data.users) {
      assert(typeof u.id === 'string' && u.id.length > 0, 'Directory user has id');
      assert(typeof u.name === 'string' && u.name.length > 0, 'Directory user has name');
      assert(u.number === undefined, 'Directory user strictly excludes phone number');
      assert(u.password_hash === undefined, 'Directory user strictly excludes password_hash');
      assert(u.created_at === undefined, 'Directory user strictly excludes created_at');
    }

    // 3. Limit validation: bounds 1-100
    const zeroLimitRes = await fetchJson('/api/v1/users?limit=0', {
      headers: { Cookie: `token=${meToken}` },
    });
    assert(zeroLimitRes.status === 400, 'GET /api/v1/users?limit=0 returns HTTP 400 VALIDATION_ERROR');

    const overLimitRes = await fetchJson('/api/v1/users?limit=101', {
      headers: { Cookie: `token=${meToken}` },
    });
    assert(overLimitRes.status === 400, 'GET /api/v1/users?limit=101 returns HTTP 400 VALIDATION_ERROR');

    // 4. Malformed cursor validation
    const malformedCursorRes = await fetchJson('/api/v1/users?cursor=not-valid-base64!', {
      headers: { Cookie: `token=${meToken}` },
    });
    assert(malformedCursorRes.status === 400, 'Malformed cursor returns HTTP 400 VALIDATION_ERROR');

    // 5. Keyset pagination traversal
    const page1Res = await fetchJson('/api/v1/users?limit=2', {
      headers: { Cookie: `token=${meToken}` },
    });
    assert(page1Res.status === 200, 'Page 1 returns HTTP 200');
    assert(page1Res.data.users.length === 2, 'Page 1 returns exactly 2 users for limit=2');
    assert(typeof page1Res.data.page.nextCursor === 'string', 'Page 1 exposes nextCursor');

    const decodedNext = decodeCursor(page1Res.data.page.nextCursor);
    assert(typeof decodedNext.createdAt === 'string' && typeof decodedNext.id === 'string', 'nextCursor decodes to valid ISO timestamp and UUID');

    const page2Res = await fetchJson(`/api/v1/users?limit=2&cursor=${page1Res.data.page.nextCursor}`, {
      headers: { Cookie: `token=${meToken}` },
    });
    assert(page2Res.status === 200, 'Page 2 returns HTTP 200');
    assert(page2Res.data.users.length >= 1, 'Page 2 returns remaining directory users');
    // Verify no overlap between Page 1 and Page 2
    const page1Ids = new Set(page1Res.data.users.map((u) => u.id));
    for (const u of page2Res.data.users) {
      assert(!page1Ids.has(u.id), 'Page 2 users are strictly disjoint from Page 1 users');
    }

    // 6. Name-prefix search
    const searchRes = await fetchJson('/api/v1/users?search=Alpha', {
      headers: { Cookie: `token=${meToken}` },
    });
    assert(searchRes.status === 200, 'Search query returns HTTP 200');
    assert(searchRes.data.users.some((u) => u.name === 'Alpha Directory User'), 'Search matches prefix "Alpha"');
    assert(!searchRes.data.users.some((u) => u.name === 'Beta Directory User'), 'Search excludes non-matching names');

    // Search case-insensitivity
    const caseSearchRes = await fetchJson('/api/v1/users?search=alpha', {
      headers: { Cookie: `token=${meToken}` },
    });
    assert(caseSearchRes.data.users.some((u) => u.name === 'Alpha Directory User'), 'Search is case-insensitive ("alpha")');

    // Cleanup all created test users
    await pool.query('DELETE FROM users WHERE number IN ($1, $2, $3, $4)', [
      meUserPhone,
      dirPhone1,
      dirPhone2,
      dirPhone3,
    ]);
    console.log('[smoke] Cleaned up TASK-006 test users');

    console.log('--- All Smoke Tests Passed Successfully ---');
    process.exitCode = 0;
  } catch (err) {
    console.error('[smoke] Smoke tests failed with error:', err.message, err.cause || '');
    process.exitCode = 1;
  } finally {
    if (server) {
      await new Promise((resolve) => server.close(resolve));
    }
    const finalKeys = await redis.keys('relay:ratelimit:*').catch(() => []);
    if (finalKeys.length > 0) await redis.del(...finalKeys).catch(() => {});
    await pool.end().catch(() => {});
    await redis.quit().catch(() => {});
  }
}

runSmokeTests();
