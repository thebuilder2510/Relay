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

  // Connect Redis
  await redis.connect().catch(() => {});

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

    console.log('--- All Smoke Tests Passed Successfully ---');
    process.exitCode = 0;
  } catch (err) {
    console.error('[smoke] Smoke tests failed with error:', err.message);
    process.exitCode = 1;
  } finally {
    if (server) {
      await new Promise((resolve) => server.close(resolve));
    }
    await pool.end().catch(() => {});
    await redis.quit().catch(() => {});
  }
}

runSmokeTests();
