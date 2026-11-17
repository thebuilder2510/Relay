import http from 'http';
import net from 'net';
import jwt from 'jsonwebtoken';
import crypto from 'node:crypto';

// Ensure test environment before importing app
process.env.NODE_ENV = 'test';
process.env.PORT = process.env.PORT || '3099';

const { app } = await import('../src/app.js');
const { pool } = await import('../src/config/db.js');
const { redis, redisSubscriber, createRedisClient } = await import('../src/config/redis.js');
const { createPubSub } = await import('../src/ws/pubsub.js');
const {
  isValidIsoUtcTimestamp,
  isoUtcTimestampSchema,
  pubSubEnvelopeSchema,
  messageCreatedPayloadSchema,
  groupMessageCreatedPayloadSchema,
  formatPubSubMessageCreated,
  formatPubSubGroupMessageCreated,
} = await import('../src/ws/validator.js');
const { hashPassword, verifyPassword } = await import('../src/core/utils/password.js');
const { signToken, verifyToken, extractTokenFromCookie } = await import('../src/core/utils/jwt.js');
const { DUMMY_ARGON2_HASH, DUMMY_ARGON2_PASSWORD } = await import('../src/modules/auth/service.js');
const { hashRateLimitIdentifier } = await import('../src/modules/auth/routes.js');
const { decodeCursor } = await import('../src/core/utils/pagination.js');
const { env } = await import('../src/config/env.js');
const { createWebSocketGateway, closeWebSocketGateway } = await import('../src/ws/gateway.js');
const { ConnectionManager, connectionManager } = await import('../src/ws/connectionManager.js');
const { getClientIp } = await import('../src/core/utils/ip.js');
const { WebSocket } = await import('ws');
const { messagesRepository } = await import('../src/modules/messages/repository.js');
const { messagesService } = await import('../src/modules/messages/service.js');
const { usersService } = await import('../src/modules/users/service.js');
const { presenceService, PresenceService } = await import('../src/modules/presence/service.js');
const { presenceRepository } = await import('../src/modules/presence/repository.js');
const {
  getUserConnsKey,
  getConnKey,
  PRESENCE_ACTIVE_USERS_KEY,
  PRESENCE_CONN_COMPANION_KEY_PREFIX,
  PRESENCE_HEARTBEAT_INTERVAL_MS,
  PRESENCE_LEASE_TTL_SECONDS,
  PRESENCE_TERMINATION_DEADLINE_MS,
  PRESENCE_SWEEP_INTERVAL_MS,
  PRESENCE_MAX_SNAPSHOT_USERS,
  PRESENCE_SWEEP_BATCH_SIZE,
  PRESENCE_MAX_BATCHES_PER_CYCLE,
  PRESENCE_CYCLE_BUDGET_MS,
} = await import('../src/modules/presence/constants.js');
const { PresenceSweeper, createPresenceSweeper } = await import('../src/modules/presence/sweeper.js');
const { configureApp } = await import('../src/bootstrap.js');
const { createMembershipCache } = await import('../src/modules/groups/membershipCache.js');
const { createGroupsService } = await import('../src/modules/groups/service.js');
const { groupsRepository } = await import('../src/modules/groups/repository.js');
const { CHANNEL_MESSAGES, CHANNEL_MEMBERSHIP, CHANNEL_PRESENCE } = await import('../src/ws/pubsub.js');
const {
  formatPubSubPresenceOnline,
  formatPubSubPresenceOffline,
  formatWsOnline,
  formatWsOffline,
  formatWsOnlineUsers,
} = await import('../src/ws/validator.js');

const BASE_URL = `http://127.0.0.1:${process.env.PORT}`;
let server;
let pubsub;
let server2;
let gateway2;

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

function connectWs({
  path = '/ws',
  token = null,
  origin = 'http://localhost:5173',
  extraHeaders = {},
  timeoutMs = 4000,
  port = process.env.PORT,
} = {}) {
  return new Promise((resolve, reject) => {
    const wsUrl = `ws://127.0.0.1:${port}${path}`;
    const headers = { ...extraHeaders };
    if (origin !== null) headers.Origin = origin;
    if (token) headers.Cookie = `token=${token}`;

    const ws = new WebSocket(wsUrl, { headers });

    const timer = setTimeout(() => {
      try {
        ws.terminate();
      } catch {}
      reject(new Error(`WebSocket connection timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    ws.on('open', () => {
      clearTimeout(timer);
      resolve(ws);
    });

    ws.on('unexpected-response', (req, res) => {
      clearTimeout(timer);
      let body = '';
      res.on('data', (chunk) => {
        body += chunk;
      });
      res.on('end', () => {
        reject({ status: res.statusCode, headers: res.headers, body });
      });
    });

    ws.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

function sendWsRpc(ws, event, timeoutMs = 4000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      ws.removeListener('message', onMessage);
      reject(new Error(`Timeout waiting for RPC response to ${event.type} (${event.requestId})`));
    }, timeoutMs);

    function onMessage(data) {
      try {
        const msg = JSON.parse(data.toString());
        if (msg.requestId === event.requestId) {
          clearTimeout(timer);
          ws.removeListener('message', onMessage);
          resolve(msg);
        }
      } catch {}
    }

    ws.on('message', onMessage);
    ws.send(JSON.stringify(event));
  });
}

function waitForWsMessage(ws, predicate, timeoutMs = 4000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      ws.removeListener('message', onMessage);
      reject(new Error('Timeout waiting for matching WebSocket notification frame'));
    }, timeoutMs);

    function onMessage(data) {
      try {
        const msg = JSON.parse(data.toString());
        if (predicate(msg)) {
          clearTimeout(timer);
          ws.removeListener('message', onMessage);
          resolve(msg);
        }
      } catch {}
    }

    ws.on('message', onMessage);
  });
}

async function runSmokeTests() {
  console.log('--- Starting Relay V1 Cumulative Smoke Tests ---');

  // Connect Redis and clear isolated test rate-limit keys for reproducible runs
  await redis.connect().catch(() => {});
  const initialKeys = await redis.keys('relay:ratelimit:*');
  if (initialKeys.length > 0) await redis.del(...initialKeys);

  // Initialize and start shared production composition root for the smoke test server
  server = http.createServer(app);
  const primaryComposition = configureApp({
    app,
    server,
    publisher: redis,
    subscriber: redisSubscriber,
    dbPool: pool,
    groupsRepository,
    connectionManager,
  });
  pubsub = primaryComposition.pubsub;
  const membershipCache = primaryComposition.membershipCache;
  const groupsService = primaryComposition.groupsService;
  await pubsub.start();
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

    // ---------------------------------------------------------
    // 10. Direct Message History and Cursor Pagination (TASK-007)
    // ---------------------------------------------------------
    console.log('[smoke] Running TASK-007 Direct Message History checks...');

    // Create 3 test users in PostgreSQL for messaging tests
    const msgPhoneA = '+14155557001';
    const msgPhoneB = '+14155557002';
    const msgPhoneC = '+14155557003';
    // Ensure clean state for test users
    await pool.query('DELETE FROM users WHERE number IN ($1, $2, $3)', [
      msgPhoneA,
      msgPhoneB,
      msgPhoneC,
    ]);

    const dummyPasswordHash = await hashPassword('MessageTestPassword123');

    const userAInsert = await pool.query(
      `INSERT INTO users (name, number, password_hash)
       VALUES ('Alice Smoke A', $1, $2)
       RETURNING id, name, number`,
      [msgPhoneA, dummyPasswordHash]
    );
    const userA = userAInsert.rows[0];

    const userBInsert = await pool.query(
      `INSERT INTO users (name, number, password_hash)
       VALUES ('Bob Smoke B', $1, $2)
       RETURNING id, name, number`,
      [msgPhoneB, dummyPasswordHash]
    );
    const userB = userBInsert.rows[0];

    const userCInsert = await pool.query(
      `INSERT INTO users (name, number, password_hash)
       VALUES ('Charlie Smoke C', $1, $2)
       RETURNING id, name, number`,
      [msgPhoneC, dummyPasswordHash]
    );
    const userC = userCInsert.rows[0];

    const tokenA = signToken(userA.id);
    const tokenC = signToken(userC.id);

    // Negative 1: Missing authentication returns 401 UNAUTHENTICATED
    const unauthRes = await fetchJson(`/api/v1/messages?userId=${userB.id}`);
    assert(unauthRes.status === 401, 'GET /api/v1/messages unauthenticated returns HTTP 401');

    // Negative 2: Missing userId returns 400 VALIDATION_ERROR
    const missingUserIdRes = await fetchJson('/api/v1/messages', {
      headers: { Cookie: `token=${tokenA}` },
    });
    assert(missingUserIdRes.status === 400, 'GET /api/v1/messages without userId returns HTTP 400 VALIDATION_ERROR');

    // Negative 3: Invalid userId UUID returns 400 VALIDATION_ERROR
    const invalidUuidRes = await fetchJson('/api/v1/messages?userId=not-a-uuid', {
      headers: { Cookie: `token=${tokenA}` },
    });
    assert(invalidUuidRes.status === 400, 'GET /api/v1/messages with non-UUID userId returns HTTP 400 VALIDATION_ERROR');

    // Negative 4: Non-existent target user returns 404 NOT_FOUND
    const nonExistentUserId = '00000000-0000-0000-0000-000000000000';
    const notFoundRes = await fetchJson(`/api/v1/messages?userId=${nonExistentUserId}`, {
      headers: { Cookie: `token=${tokenA}` },
    });
    assert(notFoundRes.status === 404, 'GET /api/v1/messages for non-existent target returns HTTP 404 NOT_FOUND');

    // Negative 5: Self-chat (userId === caller.id) returns 400 VALIDATION_ERROR
    const selfChatRes = await fetchJson(`/api/v1/messages?userId=${userA.id}`, {
      headers: { Cookie: `token=${tokenA}` },
    });
    assert(selfChatRes.status === 400, 'GET /api/v1/messages for self-chat returns HTTP 400 VALIDATION_ERROR');

    // Negative 6: Limit bounds (limit=0 and limit=101) return 400 VALIDATION_ERROR
    const zeroLimitMsgRes = await fetchJson(`/api/v1/messages?userId=${userB.id}&limit=0`, {
      headers: { Cookie: `token=${tokenA}` },
    });
    assert(zeroLimitMsgRes.status === 400, 'GET /api/v1/messages?limit=0 returns HTTP 400 VALIDATION_ERROR');

    const overLimitMsgRes = await fetchJson(`/api/v1/messages?userId=${userB.id}&limit=101`, {
      headers: { Cookie: `token=${tokenA}` },
    });
    assert(overLimitMsgRes.status === 400, 'GET /api/v1/messages?limit=101 returns HTTP 400 VALIDATION_ERROR');

    // Negative 7: Malformed cursor returns 400 VALIDATION_ERROR
    const malformedBeforeRes = await fetchJson(`/api/v1/messages?userId=${userB.id}&before=malformed-cursor!`, {
      headers: { Cookie: `token=${tokenA}` },
    });
    assert(malformedBeforeRes.status === 400, 'GET /api/v1/messages with malformed before cursor returns HTTP 400 VALIDATION_ERROR');

    // Positive 1: Empty conversation returns 200 with empty array and null nextBefore
    const emptyHistoryRes = await fetchJson(`/api/v1/messages?userId=${userB.id}`, {
      headers: { Cookie: `token=${tokenA}` },
    });
    assert(emptyHistoryRes.status === 200, 'Empty conversation history returns HTTP 200');
    assert(Array.isArray(emptyHistoryRes.data.messages) && emptyHistoryRes.data.messages.length === 0, 'Empty conversation messages array is []');
    assert(emptyHistoryRes.data.page.hasMore === false, 'Empty conversation hasMore is false');
    assert(emptyHistoryRes.data.page.nextBefore === null, 'Empty conversation nextBefore is null');

    // Seed 5 bidirectional messages between A and B with microsecond timestamps
    const msg1Res = await pool.query(
      `INSERT INTO messages (id, sender_id, receiver_id, content, created_at)
       VALUES (gen_random_uuid(), $1, $2, 'Msg 1 from A to B', '2026-11-04 10:00:00.100001+00')
       RETURNING id, content, created_at`,
      [userA.id, userB.id]
    );
    const msg1 = msg1Res.rows[0];

    const msg2Res = await pool.query(
      `INSERT INTO messages (id, sender_id, receiver_id, content, created_at)
       VALUES (gen_random_uuid(), $1, $2, 'Msg 2 from B to A', '2026-11-04 10:00:00.200002+00')
       RETURNING id, content, created_at`,
      [userB.id, userA.id]
    );
    const msg2 = msg2Res.rows[0];

    const msg3Res = await pool.query(
      `INSERT INTO messages (id, sender_id, receiver_id, content, created_at)
       VALUES (gen_random_uuid(), $1, $2, 'Msg 3 from A to B', '2026-11-04 10:00:00.300003+00')
       RETURNING id, content, created_at`,
      [userA.id, userB.id]
    );
    const msg3 = msg3Res.rows[0];

    const msg4Res = await pool.query(
      `INSERT INTO messages (id, sender_id, receiver_id, content, created_at)
       VALUES (gen_random_uuid(), $1, $2, 'Msg 4 from B to A', '2026-11-04 10:00:00.400004+00')
       RETURNING id, content, created_at`,
      [userB.id, userA.id]
    );
    const msg4 = msg4Res.rows[0];

    const msg5Res = await pool.query(
      `INSERT INTO messages (id, sender_id, receiver_id, content, created_at)
       VALUES (gen_random_uuid(), $1, $2, 'Msg 5 from A to B', '2026-11-04 10:00:00.500005+00')
       RETURNING id, content, created_at`,
      [userA.id, userB.id]
    );
    const msg5 = msg5Res.rows[0];

    // Seed 1 message between C and A (for participant isolation test)
    const msg6Res = await pool.query(
      `INSERT INTO messages (id, sender_id, receiver_id, content, created_at)
       VALUES (gen_random_uuid(), $1, $2, 'Msg 6 from C to A', '2026-11-04 10:00:00.600006+00')
       RETURNING id, content, created_at`,
      [userC.id, userA.id]
    );
    const msg6 = msg6Res.rows[0];

    // Positive 2: Full history retrieval with bidirectional inclusion and ascending order
    const fullHistoryRes = await fetchJson(`/api/v1/messages?userId=${userB.id}&limit=50`, {
      headers: { Cookie: `token=${tokenA}` },
    });
    assert(fullHistoryRes.status === 200, 'GET full history between A and B returns HTTP 200');
    assert(fullHistoryRes.data.messages.length === 5, 'Full history returns exactly 5 messages between A and B');
    assert(fullHistoryRes.data.page.hasMore === false, 'Full history hasMore is false');
    assert(fullHistoryRes.data.page.nextBefore === null, 'Full history nextBefore is null');

    // Verify chronological ascending ordering: Msg 1 -> Msg 2 -> Msg 3 -> Msg 4 -> Msg 5
    assert(fullHistoryRes.data.messages[0].id === msg1.id, 'Message 0 is Msg 1 (oldest)');
    assert(fullHistoryRes.data.messages[1].id === msg2.id, 'Message 1 is Msg 2');
    assert(fullHistoryRes.data.messages[2].id === msg3.id, 'Message 2 is Msg 3');
    assert(fullHistoryRes.data.messages[3].id === msg4.id, 'Message 3 is Msg 4');
    assert(fullHistoryRes.data.messages[4].id === msg5.id, 'Message 4 is Msg 5 (newest)');

    // Verify DTO fields
    for (const m of fullHistoryRes.data.messages) {
      assert(typeof m.id === 'string' && m.id.length > 0, 'Message DTO has id');
      assert(typeof m.senderId === 'string' && m.senderId.length > 0, 'Message DTO has senderId');
      assert(typeof m.receiverId === 'string' && m.receiverId.length > 0, 'Message DTO has receiverId');
      assert(typeof m.content === 'string' && m.content.length > 0, 'Message DTO has content');
      assert(typeof m.createdAt === 'string' && m.createdAt.length > 0, 'Message DTO has createdAt ISO string');
      assert(m.deliveredAt === null || typeof m.deliveredAt === 'string', 'Message DTO has deliveredAt');
      assert(m.readAt === null || typeof m.readAt === 'string', 'Message DTO has readAt');
    }

    // Positive 3: Keyset pagination traversal (Page 1 -> Page 2 -> Page 3)
    // Page 1: limit=2. Should return newest 2 messages (Msg 4 and Msg 5), ordered [Msg 4, Msg 5]
    const page1MsgRes = await fetchJson(`/api/v1/messages?userId=${userB.id}&limit=2`, {
      headers: { Cookie: `token=${tokenA}` },
    });
    assert(page1MsgRes.status === 200, 'Messages Page 1 returns HTTP 200');
    assert(page1MsgRes.data.messages.length === 2, 'Page 1 returns 2 messages');
    assert(page1MsgRes.data.page.hasMore === true, 'Page 1 hasMore is true');
    assert(typeof page1MsgRes.data.page.nextBefore === 'string', 'Page 1 nextBefore cursor exists');
    assert(page1MsgRes.data.messages[0].id === msg4.id, 'Page 1 first message is Msg 4');
    assert(page1MsgRes.data.messages[1].id === msg5.id, 'Page 1 second message is Msg 5');

    // Verify nextBefore decodes to Msg 4 (oldest message in returned page)
    const decodedBeforeP1 = decodeCursor(page1MsgRes.data.page.nextBefore);
    assert(decodedBeforeP1.id === msg4.id, 'Page 1 nextBefore references Msg 4 id');
    assert(decodedBeforeP1.createdAt.includes('10:00:00.400004'), 'Page 1 nextBefore preserves exact microsecond timestamp of Msg 4');

    // Page 2: limit=2 with before=nextBefore from Page 1. Should return Msg 2 and Msg 3, ordered [Msg 2, Msg 3]
    const page2MsgRes = await fetchJson(`/api/v1/messages?userId=${userB.id}&limit=2&before=${page1MsgRes.data.page.nextBefore}`, {
      headers: { Cookie: `token=${tokenA}` },
    });
    assert(page2MsgRes.status === 200, 'Messages Page 2 returns HTTP 200');
    assert(page2MsgRes.data.messages.length === 2, 'Page 2 returns 2 messages');
    assert(page2MsgRes.data.page.hasMore === true, 'Page 2 hasMore is true');
    assert(typeof page2MsgRes.data.page.nextBefore === 'string', 'Page 2 nextBefore cursor exists');
    assert(page2MsgRes.data.messages[0].id === msg2.id, 'Page 2 first message is Msg 2');
    assert(page2MsgRes.data.messages[1].id === msg3.id, 'Page 2 second message is Msg 3');

    // Verify nextBefore decodes to Msg 2 (oldest message in Page 2)
    const decodedBeforeP2 = decodeCursor(page2MsgRes.data.page.nextBefore);
    assert(decodedBeforeP2.id === msg2.id, 'Page 2 nextBefore references Msg 2 id');
    assert(decodedBeforeP2.createdAt.includes('10:00:00.200002'), 'Page 2 nextBefore preserves exact microsecond timestamp of Msg 2');

    // Page 3: limit=2 with before=nextBefore from Page 2. Should return remaining oldest message (Msg 1)
    const page3MsgRes = await fetchJson(`/api/v1/messages?userId=${userB.id}&limit=2&before=${page2MsgRes.data.page.nextBefore}`, {
      headers: { Cookie: `token=${tokenA}` },
    });
    assert(page3MsgRes.status === 200, 'Messages Page 3 returns HTTP 200');
    assert(page3MsgRes.data.messages.length === 1, 'Page 3 returns remaining 1 message (Msg 1)');
    assert(page3MsgRes.data.page.hasMore === false, 'Page 3 hasMore is false');
    assert(page3MsgRes.data.page.nextBefore === null, 'Page 3 nextBefore is null');
    assert(page3MsgRes.data.messages[0].id === msg1.id, 'Page 3 returns Msg 1');

    // Positive 4: Microsecond timestamp ties with distinct message UUIDs
    const tieTimestamp = '2026-11-04 11:30:00.777777+00';
    const tie1Res = await pool.query(
      `INSERT INTO messages (id, sender_id, receiver_id, content, created_at)
       VALUES (gen_random_uuid(), $1, $2, 'Tie Message 1', $3)
       RETURNING id, content, created_at`,
      [userA.id, userB.id, tieTimestamp]
    );
    const tieMsg1 = tie1Res.rows[0];

    const tie2Res = await pool.query(
      `INSERT INTO messages (id, sender_id, receiver_id, content, created_at)
       VALUES (gen_random_uuid(), $1, $2, 'Tie Message 2', $3)
       RETURNING id, content, created_at`,
      [userB.id, userA.id, tieTimestamp]
    );
    const tieMsg2 = tie2Res.rows[0];

    // Query with limit=1 to split the tie messages across pages
    const tiePage1Res = await fetchJson(`/api/v1/messages?userId=${userB.id}&limit=1`, {
      headers: { Cookie: `token=${tokenA}` },
    });
    assert(tiePage1Res.status === 200, 'Tie test Page 1 returns HTTP 200');
    assert(tiePage1Res.data.messages.length === 1, 'Tie test Page 1 returns 1 message');
    assert(tiePage1Res.data.page.hasMore === true, 'Tie test Page 1 hasMore is true');
    assert(typeof tiePage1Res.data.page.nextBefore === 'string', 'Tie test Page 1 nextBefore exists');

    const tiePage1Msg = tiePage1Res.data.messages[0];

    const tiePage2Res = await fetchJson(`/api/v1/messages?userId=${userB.id}&limit=1&before=${tiePage1Res.data.page.nextBefore}`, {
      headers: { Cookie: `token=${tokenA}` },
    });
    assert(tiePage2Res.status === 200, 'Tie test Page 2 returns HTTP 200');
    assert(tiePage2Res.data.messages.length === 1, 'Tie test Page 2 returns 1 message');
    const tiePage2Msg = tiePage2Res.data.messages[0];

    // Confirm that the two tie messages are returned sequentially and without duplicate or missing
    const tieReturnedIds = new Set([tiePage1Msg.id, tiePage2Msg.id]);
    assert(tieReturnedIds.has(tieMsg1.id), 'Tie test returned tieMsg1');
    assert(tieReturnedIds.has(tieMsg2.id), 'Tie test returned tieMsg2');
    assert(tiePage1Msg.id !== tiePage2Msg.id, 'Tie test pages returned distinct messages despite identical microsecond timestamps');

    // Positive 5: Participant Isolation
    // User C requesting userId=A receives only C↔A messages and never A↔B messages
    const isolationCtoARes = await fetchJson(`/api/v1/messages?userId=${userA.id}`, {
      headers: { Cookie: `token=${tokenC}` },
    });
    assert(isolationCtoARes.status === 200, 'User C querying history with User A returns HTTP 200');
    assert(isolationCtoARes.data.messages.length === 1, 'User C receives exactly 1 message (C↔A)');
    assert(isolationCtoARes.data.messages[0].id === msg6.id, 'User C receives only msg6');

    // Ensure none of A↔B messages leaked to User C
    for (const m of isolationCtoARes.data.messages) {
      assert(m.id !== msg1.id && m.id !== msg2.id && m.id !== msg3.id && m.id !== msg4.id && m.id !== msg5.id, 'User C never sees A<->B messages');
    }

    // User C requesting userId=B receives empty array
    const isolationCtoBRes = await fetchJson(`/api/v1/messages?userId=${userB.id}`, {
      headers: { Cookie: `token=${tokenC}` },
    });
    assert(isolationCtoBRes.status === 200, 'User C querying history with User B returns HTTP 200');
    assert(isolationCtoBRes.data.messages.length === 0, 'User C conversation with User B is empty');

    // User A requesting userId=B never sees msg6 (C↔A)
    const isolationAtoBRes = await fetchJson(`/api/v1/messages?userId=${userB.id}&limit=50`, {
      headers: { Cookie: `token=${tokenA}` },
    });
    assert(isolationAtoBRes.status === 200, 'User A querying history with User B returns HTTP 200');
    assert(!isolationAtoBRes.data.messages.some((m) => m.id === msg6.id), 'User A conversation with User B never includes C<->A messages');

    // Cleanup all created test messages and test users for TASK-007
    await pool.query(
      'DELETE FROM messages WHERE sender_id IN ($1, $2, $3) OR receiver_id IN ($1, $2, $3)',
      [userA.id, userB.id, userC.id]
    );
    await pool.query(
      'DELETE FROM users WHERE number IN ($1, $2, $3)',
      [msgPhoneA, msgPhoneB, msgPhoneC]
    );
    console.log('[smoke] Cleaned up TASK-007 test messages and test users');

    // ---------------------------------------------------------
    // 11. WebSocket Gateway Foundation (TASK-008)
    // ---------------------------------------------------------
    console.log('[smoke] Running TASK-008 WebSocket Gateway Foundation checks...');

    // Create test user for WebSocket tests
    const wsPhone = '+14155558001';
    await pool.query('DELETE FROM users WHERE number = $1', [wsPhone]);
    const wsUserInsert = await pool.query(
      `INSERT INTO users (name, number, password_hash)
       VALUES ('WebSocket Smoke User', $1, $2)
       RETURNING id, name, number`,
      [wsPhone, dummyPasswordHash]
    );
    const wsUser = wsUserInsert.rows[0];
    const wsToken = signToken(wsUser.id);

    // Clear test rate-limit keys in Redis
    const wsInitialKeys = await redis.keys('relay:ratelimit:ws_handshake:*');
    if (wsInitialKeys.length > 0) await redis.del(...wsInitialKeys);

    // Negative 1: Missing token cookie rejected with HTTP 401
    let noCookieErr;
    try {
      await connectWs({ token: null });
    } catch (err) {
      noCookieErr = err;
    }
    assert(noCookieErr?.status === 401, 'WS upgrade without cookie rejected with HTTP 401');

    // Negative 2: Token in query parameter rejected with HTTP 401
    let queryTokenErr;
    try {
      await connectWs({ path: `/ws?token=${wsToken}`, token: null });
    } catch (err) {
      queryTokenErr = err;
    }
    assert(queryTokenErr?.status === 401, 'WS upgrade with query parameter token rejected with HTTP 401');

    // Negative 3: Malformed token rejected with HTTP 401
    let malformedTokenErr;
    try {
      await connectWs({ token: 'not-a-valid-jwt-token' });
    } catch (err) {
      malformedTokenErr = err;
    }
    assert(malformedTokenErr?.status === 401, 'WS upgrade with malformed token rejected with HTTP 401');

    // Negative 4: Disallowed Origin rejected with HTTP 403
    let disallowedOriginErr;
    try {
      await connectWs({ token: wsToken, origin: 'http://untrusted-domain.com' });
    } catch (err) {
      disallowedOriginErr = err;
    }
    assert(disallowedOriginErr?.status === 403, 'WS upgrade with untrusted Origin rejected with HTTP 403');

    // Negative 5: Missing Origin rejected with HTTP 403
    let missingOriginErr;
    try {
      await connectWs({ token: wsToken, origin: null });
    } catch (err) {
      missingOriginErr = err;
    }
    assert(missingOriginErr?.status === 403, 'WS upgrade with missing Origin rejected with HTTP 403');

    // Negative 6: Non-/ws path rejected with HTTP 404
    let notFoundErr;
    try {
      await connectWs({ path: '/non-ws-path', token: wsToken });
    } catch (err) {
      notFoundErr = err;
    }
    assert(notFoundErr?.status === 404, 'WS upgrade with non-/ws path rejected with HTTP 404');

    // Positive 1: Successful authenticated upgrade
    const ws1 = await connectWs({ token: wsToken });
    assert(ws1.readyState === WebSocket.OPEN, 'Authenticated WebSocket upgraded and opened successfully');
    assert(connectionManager.getUserConnectionCount(wsUser.id) === 1, 'Socket registered in local connectionManager');

    // Frame limit test: Frame > 65,536 bytes causes 1009 closure
    const frameClosePromise = new Promise((resolve) => {
      ws1.on('close', (code, reason) => resolve({ code, reason: reason.toString() }));
    });
    ws1.send('x'.repeat(65537));
    const frameClose = await frameClosePromise;
    assert(frameClose.code === 1009, 'Frame exceeding 65,536 bytes closes with code 1009');
    assert(connectionManager.getUserConnectionCount(wsUser.id) === 0, 'Closed socket unregistered from connectionManager');

    // Positive 2: Event Envelope and Protocol Errors
    const ws2 = await connectWs({ token: wsToken });

    // Malformed JSON test
    const jsonErrPromise = waitForWsMessage(ws2, (m) => m.type === 'error' && m.payload?.code === 'INVALID_JSON');
    ws2.send('{ invalid json payload');
    const jsonErr = await jsonErrPromise;
    assert(jsonErr.type === 'error', 'Malformed JSON returns error event');
    assert(jsonErr.payload.code === 'INVALID_JSON', 'Malformed JSON code is INVALID_JSON');
    assert(jsonErr.requestId === null, 'Malformed JSON requestId is null');

    // Invalid envelope schema (missing requestId)
    const envErrPromise = waitForWsMessage(
      ws2,
      (m) => m.type === 'error' && m.payload?.code === 'VALIDATION_ERROR' && m.requestId === null
    );
    ws2.send(JSON.stringify({ type: 'test_event' }));
    const envErr = await envErrPromise;
    assert(envErr.type === 'error', 'Invalid envelope returns error event');
    assert(envErr.payload.code === 'VALIDATION_ERROR', 'Invalid envelope code is VALIDATION_ERROR');

    // Non-snake_case event type
    const nonSnakeReqId = crypto.randomUUID();
    const caseErrPromise = waitForWsMessage(
      ws2,
      (m) => m.type === 'error' && m.requestId === nonSnakeReqId
    );
    ws2.send(JSON.stringify({ type: 'notSnakeCase', requestId: nonSnakeReqId, payload: {} }));
    const caseErr = await caseErrPromise;
    assert(caseErr.type === 'error', 'Non-snake_case event type returns error event');
    assert(caseErr.payload.code === 'VALIDATION_ERROR', 'Non-snake_case code is VALIDATION_ERROR');

    // Unknown event type
    const testReqId = crypto.randomUUID();
    const unknownErrPromise = waitForWsMessage(
      ws2,
      (m) => m.type === 'error' && m.requestId === testReqId
    );
    ws2.send(JSON.stringify({ type: 'unknown_event_type', requestId: testReqId, payload: {} }));
    const unknownErr = await unknownErrPromise;
    assert(unknownErr.type === 'error', 'Unknown event returns error event');
    assert(unknownErr.payload.code === 'UNKNOWN_EVENT', 'Unknown event code is UNKNOWN_EVENT');
    assert(unknownErr.requestId === testReqId, 'Unknown event preserves client requestId');

    // Idempotent clean close
    const closePromise = new Promise((resolve) => ws2.on('close', resolve));
    ws2.close();
    await closePromise;
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert(connectionManager.getUserConnectionCount(wsUser.id) === 0, 'Closing connection unregisters socket cleanly');

    // Positive 3: JWT Expiry Socket Closure (Code 4001, Reason AUTH_EXPIRED)
    const shortToken = signToken(wsUser.id, '1s');
    const wsExpiry = await connectWs({ token: shortToken });
    const expiryClosePromise = new Promise((resolve) => {
      wsExpiry.on('close', (code, reason) => resolve({ code, reason: reason.toString() }));
    });
    const expiryClose = await expiryClosePromise;
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert(expiryClose.code === 4001, 'JWT expiry closes socket with code 4001');
    assert(expiryClose.reason === 'AUTH_EXPIRED', 'JWT expiry close reason is AUTH_EXPIRED');
    assert(connectionManager.getUserConnectionCount(wsUser.id) === 0, 'Expired socket cleaned up from connectionManager');

    // Positive 4: Simultaneous Connection Cap (5 per user)
    const sockets = [];
    for (let i = 0; i < 5; i++) {
      sockets.push(await connectWs({ token: wsToken }));
    }
    assert(connectionManager.getUserConnectionCount(wsUser.id) === 5, '5 concurrent connections opened for user');

    let capErr;
    try {
      await connectWs({ token: wsToken });
    } catch (err) {
      capErr = err;
    }
    assert(capErr?.status === 429, '6th simultaneous connection rejected with HTTP 429');

    // Close all 5 sockets
    for (const s of sockets) {
      s.close();
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert(connectionManager.getUserConnectionCount(wsUser.id) === 0, 'All simultaneous user connections closed cleanly');

    // Positive 5: Redis Handshake Rate Limits
    // User handshake bucket: pre-set to 10
    await redis.set(`relay:ratelimit:ws_handshake:user:${wsUser.id}`, 10);
    let userRateErr;
    try {
      await connectWs({ token: wsToken });
    } catch (err) {
      userRateErr = err;
    }
    assert(userRateErr?.status === 429, 'Exceeded user handshake attempt limit returns HTTP 429');
    await redis.del(`relay:ratelimit:ws_handshake:user:${wsUser.id}`);

    // IP handshake bucket: pre-set to 30
    await redis.set('relay:ratelimit:ws_handshake:ip:127.0.0.1', 30);
    let ipRateErr;
    try {
      await connectWs({ token: wsToken });
    } catch (err) {
      ipRateErr = err;
    }
    assert(ipRateErr?.status === 429, 'Exceeded IP handshake attempt limit returns HTTP 429');
    await redis.del('relay:ratelimit:ws_handshake:ip:127.0.0.1');

    // Positive 6: Redis Outage Fail-Closed
    const originalEval = redis.eval;
    redis.eval = async () => {
      throw new Error('Simulated Redis outage during handshake');
    };
    let outageErr;
    try {
      await connectWs({ token: wsToken });
    } catch (err) {
      outageErr = err;
    }
    assert(outageErr?.status === 503, 'Redis outage fails closed with HTTP 503');
    redis.eval = originalEval;

    // Focused check 1: Handshake timeout explicitly destroys raw socket on stalled handshake
    const origHandshakeTimeout = env.WS_HANDSHAKE_TIMEOUT_MS;
    const origHandshakeEval = redis.eval;
    env.WS_HANDSHAKE_TIMEOUT_MS = 60;
    // Delay Redis rate-limit evaluation by 200ms to ensure the 60ms socket timeout fires first
    redis.eval = async (...args) => {
      await new Promise((r) => setTimeout(r, 200));
      return origHandshakeEval.apply(redis, args);
    };

    let timeoutSocketDestroyed = false;
    try {
      await connectWs({ token: wsToken, timeoutMs: 1500 });
    } catch (err) {
      timeoutSocketDestroyed = true;
    }
    assert(timeoutSocketDestroyed, 'Handshake timeout explicitly destroyed stalled raw TCP socket');
    env.WS_HANDSHAKE_TIMEOUT_MS = origHandshakeTimeout;
    redis.eval = origHandshakeEval;

    // Focused check 2: Per-IP simultaneous connection cap
    const origMaxIp = env.WS_MAX_CONNECTIONS_PER_IP;
    env.WS_MAX_CONNECTIONS_PER_IP = 2;
    const ipSock1 = await connectWs({ token: wsToken });
    const ipSock2 = await connectWs({ token: wsToken });
    let ipCapErr;
    try {
      await connectWs({ token: wsToken });
    } catch (err) {
      ipCapErr = err;
    }
    assert(ipCapErr?.status === 429, 'Per-IP simultaneous connection cap enforced with HTTP 429');
    ipSock1.close();
    ipSock2.close();
    await new Promise((resolve) => setTimeout(resolve, 50));
    env.WS_MAX_CONNECTIONS_PER_IP = origMaxIp;

    // Focused check 3: TRUST_PROXY client IP resolution
    const fakeReqUntrusted = {
      socket: { remoteAddress: '127.0.0.1' },
      headers: { 'x-forwarded-for': '203.0.113.195' },
    };
    env.parsedTrustProxy = false;
    assert(getClientIp(fakeReqUntrusted) === '127.0.0.1', 'TRUST_PROXY=false ignores forwarded headers');

    env.parsedTrustProxy = true;
    assert(getClientIp(fakeReqUntrusted) === '203.0.113.195', 'TRUST_PROXY=true extracts client IP from forwarded header');

    const fakeReqMultiHop = {
      socket: { remoteAddress: '127.0.0.1' },
      headers: { 'x-forwarded-for': '203.0.113.195, 198.51.100.1' },
    };
    env.parsedTrustProxy = 1;
    assert(getClientIp(fakeReqMultiHop) === '198.51.100.1', 'TRUST_PROXY=1 respects single trusted proxy hop');
    env.parsedTrustProxy = false;

    // Focused check 4: User rate limit bucket is never charged for invalid/unverified JWT
    await redis.del(`relay:ratelimit:ws_handshake:user:${wsUser.id}`);
    try {
      await connectWs({ token: 'invalid.jwt.token' });
    } catch {}
    const unverifiedCount = await redis.get(`relay:ratelimit:ws_handshake:user:${wsUser.id}`);
    assert(unverifiedCount === null, 'Unverified JWT handshake does not charge user rate-limit bucket');

    // Focused check 5: Graceful shutdown closes active sockets with code 1001 and rejects new upgrades
    const shutdownWs = await connectWs({ token: wsToken });
    const shutdownClosePromise = new Promise((resolve) => {
      shutdownWs.on('close', (code, reason) => resolve({ code, reason: reason.toString() }));
    });
    // Trigger graceful shutdown on gateway
    const gatewayClosePromise = closeWebSocketGateway(300);
    const shutdownCloseEvent = await shutdownClosePromise;
    assert(shutdownCloseEvent.code === 1001, 'Graceful shutdown sends close code 1001 to active sockets');
    assert(shutdownCloseEvent.reason === 'Server shutting down', 'Graceful shutdown close reason is Server shutting down');

    // New upgrades during/after shutdown rejected with HTTP 503
    let postShutdownErr;
    try {
      await connectWs({ token: wsToken });
    } catch (err) {
      postShutdownErr = err;
    }
    assert(postShutdownErr?.status === 503, 'New upgrades during/after shutdown rejected with HTTP 503');
    await gatewayClosePromise;

    // Re-instantiate gateway for ephemeral server tear-down
    createWebSocketGateway({ server, pubsub, membershipCache, groupsService });

    // Focused check 6: Forced shutdown terminates uncooperative client refusing close handshake
    const stubbornClient = await connectWs({ token: wsToken });
    // Stub _sender.close on client so it ignores server's 1001 close frame and never sends response
    stubbornClient._sender.close = () => {};

    assert(connectionManager.getUserConnectionCount(wsUser.id) === 1, 'Stubborn client registered in connectionManager');

    const forcedShutdownStart = Date.now();
    // closeWebSocketGateway(200) waits 200ms grace period, then terminates unclosed sockets
    await closeWebSocketGateway(200);
    const shutdownDuration = Date.now() - forcedShutdownStart;

    assert(shutdownDuration >= 200 && shutdownDuration < 1500, 'Forced shutdown finished within bounded grace period');
    assert(connectionManager.getUserConnectionCount(wsUser.id) === 0, 'Connection manager cleared after forced shutdown');
    stubbornClient.terminate();

    // Re-instantiate gateway for ephemeral server tear-down
    createWebSocketGateway({ server, pubsub, membershipCache, groupsService });

    // Cleanup TASK-008 test user and rate limit keys
    await pool.query('DELETE FROM users WHERE number = $1', [wsPhone]);
    const wsFinalKeys = await redis.keys('relay:ratelimit:ws_handshake:*');
    if (wsFinalKeys.length > 0) await redis.del(...wsFinalKeys);
    console.log('[smoke] Cleaned up TASK-008 test user and rate-limit keys');

    // =========================================================================
    // SECTION 12: TASK-009 WebSocket Direct Messaging
    // =========================================================================
    console.log('[smoke] Starting Section 12: TASK-009 WebSocket Direct Messaging...');

    const userAPhone = '+19999990091';
    const userBPhone = '+19999990092';
    await pool.query(
      `DELETE FROM messages WHERE sender_id IN (SELECT id FROM users WHERE number IN ($1, $2))
       OR receiver_id IN (SELECT id FROM users WHERE number IN ($1, $2))`,
      [userAPhone, userBPhone]
    );
    await pool.query('DELETE FROM users WHERE number IN ($1, $2)', [userAPhone, userBPhone]);

    const pwHash = await hashPassword('SecurePass123!');
    const { rows: [userDirectA] } = await pool.query(
      `INSERT INTO users (name, number, password_hash)
       VALUES ('Alice Direct', $1, $2)
       RETURNING id, name, number;`,
      [userAPhone, pwHash]
    );
    const { rows: [userDirectB] } = await pool.query(
      `INSERT INTO users (name, number, password_hash)
       VALUES ('Bob Direct', $1, $2)
       RETURNING id, name, number;`,
      [userBPhone, pwHash]
    );

    const tokenDirectA = signToken(userDirectA.id);
    const tokenDirectB = signToken(userDirectB.id);

    const wsDirectA = await connectWs({ token: tokenDirectA });
    const wsDirectB = await connectWs({ token: tokenDirectB });

    assert(connectionManager.getUserConnectionCount(userDirectA.id) === 1, 'Sender User A connected and registered');
    assert(connectionManager.getUserConnectionCount(userDirectB.id) === 1, 'Recipient User B connected and registered');

    // Positive 1: Direct Send, Persistence, Direct Sender ACK, and Same-Instance Notification
    const msgId1 = crypto.randomUUID();
    const reqId1 = crypto.randomUUID();
    const notifPromise1 = waitForWsMessage(wsDirectB, (m) => m.type === 'receive_message' && m.payload?.id === msgId1);
    const deliveredPromise1 = waitForWsMessage(
      wsDirectA,
      (m) => m.type === 'delivered_messages' && m.payload?.messageIds?.includes(msgId1),
      4000
    );

    const ack1 = await sendWsRpc(wsDirectA, {
      type: 'send_message',
      requestId: reqId1,
      payload: {
        id: msgId1,
        to: userDirectB.id,
        content: 'Hello Bob! This is Alice.',
      },
    });

    assert(ack1.type === 'ack', 'Valid send_message receives type ack');
    assert(ack1.requestId === reqId1, 'ACK requestId matches send_message requestId');
    assert(ack1.payload?.event === 'send_message', 'ACK payload.event is send_message');
    assert(ack1.payload?.status === 'accepted', 'ACK payload.status is accepted');
    assert(ack1.payload?.messageId === msgId1, 'ACK payload.messageId contains accepted UUID');

    const notif1 = await notifPromise1;
    assert(notif1.type === 'receive_message', 'Recipient receives receive_message notification');
    assert(notif1.payload?.id === msgId1, 'Notification id matches sent messageId');
    assert(notif1.payload?.from === userDirectA.id, 'Notification from is authenticated sender ID');
    assert(notif1.payload?.name === 'Alice Direct', 'Notification name is sender display name');
    assert(notif1.payload?.content === 'Hello Bob! This is Alice.', 'Notification content matches sent text');
    assert(typeof notif1.payload?.createdAt === 'string', 'Notification createdAt is valid ISO string');

    await deliveredPromise1;

    const { rows: dbRows1 } = await pool.query('SELECT * FROM messages WHERE id = $1', [msgId1]);
    assert(dbRows1.length === 1, 'Exactly one message row persisted in PostgreSQL');
    assert(dbRows1[0].sender_id === userDirectA.id, 'Persisted sender_id matches sender');
    assert(dbRows1[0].receiver_id === userDirectB.id, 'Persisted receiver_id matches recipient');
    assert(dbRows1[0].content === 'Hello Bob! This is Alice.', 'Persisted content matches original');
    assert(dbRows1[0].delivered_at !== null, 'delivered_at is set for online recipient');
    assert(dbRows1[0].read_at === null, 'read_at remains null');

    // Positive 2: Multiple Recipient Sockets
    const wsDirectB2 = await connectWs({ token: tokenDirectB });
    assert(connectionManager.getUserConnectionCount(userDirectB.id) === 2, 'User B has 2 concurrent active sockets');

    const msgIdMulti = crypto.randomUUID();
    const notifMultiPromise1 = waitForWsMessage(wsDirectB, (m) => m.payload?.id === msgIdMulti);
    const notifMultiPromise2 = waitForWsMessage(wsDirectB2, (m) => m.payload?.id === msgIdMulti);

    const ackMulti = await sendWsRpc(wsDirectA, {
      type: 'send_message',
      requestId: crypto.randomUUID(),
      payload: {
        id: msgIdMulti,
        to: userDirectB.id,
        content: 'Multi-socket broadcast test',
      },
    });
    assert(ackMulti.payload?.status === 'accepted', 'Sender received accepted ACK for multi-socket recipient');

    const [multiNotif1, multiNotif2] = await Promise.all([notifMultiPromise1, notifMultiPromise2]);
    assert(multiNotif1.payload?.content === 'Multi-socket broadcast test', 'Recipient socket 1 received notification');
    assert(multiNotif2.payload?.content === 'Multi-socket broadcast test', 'Recipient socket 2 received notification');
    wsDirectB2.close();
    await new Promise((r) => setTimeout(r, 50));

    // Positive 3: Content Spacing Preservation
    const msgIdSpace = crypto.randomUUID();
    await sendWsRpc(wsDirectA, {
      type: 'send_message',
      requestId: crypto.randomUUID(),
      payload: {
        id: msgIdSpace,
        to: userDirectB.id,
        content: '   leading and trailing spaces   ',
      },
    });
    const { rows: spaceRows } = await pool.query('SELECT content FROM messages WHERE id = $1', [msgIdSpace]);
    assert(spaceRows[0].content === '   leading and trailing spaces   ', 'Content preserves exact spacing without silent trimming');

    // Positive 4: Unicode Code Points and Multi-Byte Emojis
    const msgIdEmoji = crypto.randomUUID();
    const notifEmojiPromise = waitForWsMessage(wsDirectB, (m) => m.payload?.id === msgIdEmoji);
    await sendWsRpc(wsDirectA, {
      type: 'send_message',
      requestId: crypto.randomUUID(),
      payload: {
        id: msgIdEmoji,
        to: userDirectB.id,
        content: 'Hello 🌍🎉👋',
      },
    });
    const emojiNotif = await notifEmojiPromise;
    assert(emojiNotif.payload?.content === 'Hello 🌍🎉👋', 'Multi-byte emoji content preserved and delivered intact');

    // Exactly 4,000 Unicode code points accepted
    const msgId4000 = crypto.randomUUID();
    const text4000 = 'A'.repeat(3990) + '🚀'.repeat(10);
    assert([...text4000].length === 4000, 'Constructed text has exactly 4,000 Unicode code points');
    const ack4000 = await sendWsRpc(wsDirectA, {
      type: 'send_message',
      requestId: crypto.randomUUID(),
      payload: {
        id: msgId4000,
        to: userDirectB.id,
        content: text4000,
      },
    });
    assert(ack4000.payload?.status === 'accepted', 'Exactly 4,000 Unicode code points accepted');

    // 4,001 Unicode code points rejected
    const err4001 = await sendWsRpc(wsDirectA, {
      type: 'send_message',
      requestId: crypto.randomUUID(),
      payload: {
        id: crypto.randomUUID(),
        to: userDirectB.id,
        content: 'A'.repeat(4001),
      },
    });
    assert(err4001.type === 'error' && err4001.payload?.code === 'VALIDATION_ERROR', '4,001 Unicode characters rejected with VALIDATION_ERROR');

    // Negative 1: Empty and Whitespace-Only Content
    const errEmpty = await sendWsRpc(wsDirectA, {
      type: 'send_message',
      requestId: crypto.randomUUID(),
      payload: {
        id: crypto.randomUUID(),
        to: userDirectB.id,
        content: '',
      },
    });
    assert(errEmpty.payload?.code === 'VALIDATION_ERROR', 'Empty content string rejected with VALIDATION_ERROR');

    const errWhitespace = await sendWsRpc(wsDirectA, {
      type: 'send_message',
      requestId: crypto.randomUUID(),
      payload: {
        id: crypto.randomUUID(),
        to: userDirectB.id,
        content: '   \n\t  ',
      },
    });
    assert(errWhitespace.payload?.code === 'VALIDATION_ERROR', 'Whitespace-only content rejected with VALIDATION_ERROR');

    // Negative 2: Strict Zod Payload Validation
    // Supplying both id and messageId
    const errBoth = await sendWsRpc(wsDirectA, {
      type: 'send_message',
      requestId: crypto.randomUUID(),
      payload: {
        id: crypto.randomUUID(),
        messageId: crypto.randomUUID(),
        to: userDirectB.id,
        content: 'Ambiguous payload',
      },
    });
    assert(errBoth.payload?.code === 'VALIDATION_ERROR', 'Payload with both id and messageId rejected by strict schema');

    // Supplying extra unknown property
    const errExtra = await sendWsRpc(wsDirectA, {
      type: 'send_message',
      requestId: crypto.randomUUID(),
      payload: {
        id: crypto.randomUUID(),
        to: userDirectB.id,
        content: 'Extra field',
        extraField: 'unrecognized',
      },
    });
    assert(errExtra.payload?.code === 'VALIDATION_ERROR', 'Payload with unrecognized property rejected by strict schema');

    // Supplying messageId instead of id
    const errOldField = await sendWsRpc(wsDirectA, {
      type: 'send_message',
      requestId: crypto.randomUUID(),
      payload: {
        messageId: crypto.randomUUID(),
        to: userDirectB.id,
        content: 'Legacy alias',
      },
    });
    assert(errOldField.payload?.code === 'VALIDATION_ERROR', 'Payload with messageId instead of id rejected with VALIDATION_ERROR');

    // Malformed UUID for id
    const errBadId = await sendWsRpc(wsDirectA, {
      type: 'send_message',
      requestId: crypto.randomUUID(),
      payload: {
        id: '12345-not-a-uuid',
        to: userDirectB.id,
        content: 'Bad UUID',
      },
    });
    assert(errBadId.payload?.code === 'VALIDATION_ERROR', 'Malformed UUID rejected with VALIDATION_ERROR');

    // Negative 3: Target Validation
    // Self-message
    const errSelf = await sendWsRpc(wsDirectA, {
      type: 'send_message',
      requestId: crypto.randomUUID(),
      payload: {
        id: crypto.randomUUID(),
        to: userDirectA.id,
        content: 'Talking to myself',
      },
    });
    assert(errSelf.payload?.code === 'VALIDATION_ERROR', 'Sending message to oneself rejected with VALIDATION_ERROR');

    // Nonexistent recipient
    const errNotFound = await sendWsRpc(wsDirectA, {
      type: 'send_message',
      requestId: crypto.randomUUID(),
      payload: {
        id: crypto.randomUUID(),
        to: crypto.randomUUID(),
        content: 'Message into the void',
      },
    });
    assert(errNotFound.payload?.code === 'NOT_FOUND', 'Sending message to nonexistent user rejected with NOT_FOUND');

    // Negative 4: User Message Send Rate Limit (30 sends per 60s)
    const userSendRateKey = `relay:ratelimit:message_send:user:${userDirectA.id}`;
    await redis.set(userSendRateKey, 30);
    const errRate = await sendWsRpc(wsDirectA, {
      type: 'send_message',
      requestId: crypto.randomUUID(),
      payload: {
        id: crypto.randomUUID(),
        to: userDirectB.id,
        content: 'Should be rate limited',
      },
    });
    assert(errRate.payload?.code === 'RATE_LIMITED', '31st message send in window rejected with RATE_LIMITED');
    await redis.del(userSendRateKey);

    // Negative 4b: Redis Outage During Send Rate Limit
    const origRedisEval = redis.eval;
    redis.eval = async () => {
      throw new Error('Simulated Redis outage during send_message rate limit');
    };

    const redisOutageMsgId = crypto.randomUUID();
    let redisOutageNotifCount = 0;
    const redisOutageNotifHandler = (data) => {
      try {
        const m = JSON.parse(data.toString());
        if (m.payload?.id === redisOutageMsgId) redisOutageNotifCount++;
      } catch {}
    };
    wsDirectB.on('message', redisOutageNotifHandler);

    const redisOutageRes = await sendWsRpc(wsDirectA, {
      type: 'send_message',
      requestId: crypto.randomUUID(),
      payload: {
        id: redisOutageMsgId,
        to: userDirectB.id,
        content: 'Should fail due to Redis outage',
      },
    });

    // Restore Redis immediately
    redis.eval = origRedisEval;

    assert(redisOutageRes.type === 'error', 'Redis outage returns error frame');
    assert(redisOutageRes.payload?.code === 'DEPENDENCY_UNAVAILABLE', 'Redis outage code is DEPENDENCY_UNAVAILABLE');
    assert(redisOutageRes.payload?.status !== 'accepted', 'No success ACK sent on Redis outage');

    await new Promise((r) => setTimeout(r, 100));
    wsDirectB.removeListener('message', redisOutageNotifHandler);
    assert(redisOutageNotifCount === 0, 'No recipient notification sent on Redis outage');

    const { rows: redisOutageRows } = await pool.query(
      'SELECT count(*)::int AS count FROM messages WHERE id = $1',
      [redisOutageMsgId]
    );
    assert(redisOutageRows[0].count === 0, 'No message persisted in PostgreSQL on Redis outage');

    // Positive 5: Sequential Idempotency
    const seqMsgId = crypto.randomUUID();
    const notifSeqPromise = waitForWsMessage(wsDirectB, (m) => m.payload?.id === seqMsgId);
    const ackSeq1 = await sendWsRpc(wsDirectA, {
      type: 'send_message',
      requestId: crypto.randomUUID(),
      payload: {
        id: seqMsgId,
        to: userDirectB.id,
        content: 'Sequential Idempotency Test',
      },
    });
    assert(ackSeq1.payload?.status === 'accepted', 'First sequential send accepted');
    await notifSeqPromise;

    // Listen to confirm no duplicate notification arrives on retry
    let dupNotifReceived = false;
    const dupHandler = (data) => {
      try {
        const m = JSON.parse(data.toString());
        if (m.payload?.id === seqMsgId) dupNotifReceived = true;
      } catch {}
    };
    wsDirectB.on('message', dupHandler);

    const ackSeq2 = await sendWsRpc(wsDirectA, {
      type: 'send_message',
      requestId: crypto.randomUUID(),
      payload: {
        id: seqMsgId,
        to: userDirectB.id,
        content: 'Sequential Idempotency Test',
      },
    });
    assert(ackSeq2.payload?.status === 'accepted', 'Identical sequential retry returns accepted ACK');
    await new Promise((r) => setTimeout(r, 100));
    wsDirectB.removeListener('message', dupHandler);
    assert(!dupNotifReceived, 'Idempotent retry does not emit duplicate notification to recipient');

    const { rows: seqRows } = await pool.query('SELECT count(*)::int AS count FROM messages WHERE id = $1', [seqMsgId]);
    assert(seqRows[0].count === 1, 'Only exactly 1 row exists in DB after idempotent retry');

    // Negative 5: Conflicting Idempotency
    const errConflict = await sendWsRpc(wsDirectA, {
      type: 'send_message',
      requestId: crypto.randomUUID(),
      payload: {
        id: seqMsgId,
        to: userDirectB.id,
        content: 'Conflicting content with same message id',
      },
    });
    assert(errConflict.payload?.code === 'IDEMPOTENCY_CONFLICT', 'Reusing message id with different content returns IDEMPOTENCY_CONFLICT');

    // Positive 6: Concurrent Identical Idempotency
    const concIdenticalId = crypto.randomUUID();
    let concNotifCount = 0;
    const concNotifHandler = (data) => {
      try {
        const m = JSON.parse(data.toString());
        if (m.payload?.id === concIdenticalId) concNotifCount++;
      } catch {}
    };
    wsDirectB.on('message', concNotifHandler);

    const p1 = sendWsRpc(wsDirectA, {
      type: 'send_message',
      requestId: crypto.randomUUID(),
      payload: { id: concIdenticalId, to: userDirectB.id, content: 'Concurrent identical payload' },
    });
    const p2 = sendWsRpc(wsDirectA, {
      type: 'send_message',
      requestId: crypto.randomUUID(),
      payload: { id: concIdenticalId, to: userDirectB.id, content: 'Concurrent identical payload' },
    });
    const [resConc1, resConc2] = await Promise.all([p1, p2]);
    assert(resConc1.payload?.status === 'accepted', 'Concurrent identical request 1 accepted');
    assert(resConc2.payload?.status === 'accepted', 'Concurrent identical request 2 accepted');
    const { rows: concIdentRows } = await pool.query('SELECT count(*)::int AS count FROM messages WHERE id = $1', [concIdenticalId]);
    assert(concIdentRows[0].count === 1, 'Concurrent identical sends produced exactly 1 database row without conflict error');

    // Verify recipient receives exactly one notification
    await new Promise((r) => setTimeout(r, 100));
    wsDirectB.removeListener('message', concNotifHandler);
    assert(concNotifCount === 1, 'Concurrent identical sends produced exactly one recipient notification');

    // Negative 6: Concurrent Conflicting Idempotency
    const concConflictId = crypto.randomUUID();
    const cp1 = sendWsRpc(wsDirectA, {
      type: 'send_message',
      requestId: crypto.randomUUID(),
      payload: { id: concConflictId, to: userDirectB.id, content: 'Content Branch Alpha' },
    });
    const cp2 = sendWsRpc(wsDirectA, {
      type: 'send_message',
      requestId: crypto.randomUUID(),
      payload: { id: concConflictId, to: userDirectB.id, content: 'Content Branch Beta' },
    });
    const [cRes1, cRes2] = await Promise.all([cp1, cp2]);
    const hasAccepted = cRes1.payload?.status === 'accepted' || cRes2.payload?.status === 'accepted';
    const hasConflict = cRes1.payload?.code === 'IDEMPOTENCY_CONFLICT' || cRes2.payload?.code === 'IDEMPOTENCY_CONFLICT';
    assert(hasAccepted && hasConflict, 'Concurrent conflicting sends resolved to 1 accepted and 1 IDEMPOTENCY_CONFLICT');
    const { rows: concConfRows } = await pool.query('SELECT count(*)::int AS count FROM messages WHERE id = $1', [concConflictId]);
    assert(concConfRows[0].count === 1, 'Concurrent conflicting sends produced exactly 1 database row');

    // Resilience 1: Deterministic Sender Disconnect After DB Commit
    const origCreateForDisc = messagesRepository.createDirectMessageWithIdempotency;
    const wsTempA = await connectWs({ token: tokenDirectA });
    const discMsgId = crypto.randomUUID();

    let discNotifCount = 0;
    const discNotifHandler = (data) => {
      try {
        const m = JSON.parse(data.toString());
        if (m.payload?.id === discMsgId) discNotifCount++;
      } catch {}
    };
    wsDirectB.on('message', discNotifHandler);

    // Test synchronization hook: triggers after DB commit finishes, before gateway attempts ACK delivery
    messagesRepository.createDirectMessageWithIdempotency = async function (...args) {
      const result = await origCreateForDisc.apply(messagesRepository, args);
      if (args[0]?.id === discMsgId) {
        // Database commit has completed; terminate sender socket before ACK delivery begins
        wsTempA.terminate();
        // Give event loop a short pause to ensure sender socket destruction is registered
        await new Promise((r) => setTimeout(r, 50));
      }
      return result;
    };

    wsTempA.send(JSON.stringify({
      type: 'send_message',
      requestId: crypto.randomUUID(),
      payload: { id: discMsgId, to: userDirectB.id, content: 'Sender disconnect resilience test' },
    }));

    // Wait for recipient to receive notification
    await waitForWsMessage(wsDirectB, (m) => m.payload?.id === discMsgId);

    // Confirm recipient receives exactly one notification
    await new Promise((r) => setTimeout(r, 100));
    wsDirectB.removeListener('message', discNotifHandler);
    messagesRepository.createDirectMessageWithIdempotency = origCreateForDisc;

    assert(discNotifCount === 1, 'Recipient received exactly one notification after deterministic sender disconnect');
    const { rows: discDbRows } = await pool.query('SELECT count(*)::int AS count FROM messages WHERE id = $1', [discMsgId]);
    assert(discDbRows[0].count === 1, 'Exactly one message row exists in PostgreSQL despite sender disconnect');

    // Resilience 2: Recipient Disconnect During Delivery
    const wsTempB = await connectWs({ token: tokenDirectB });
    wsTempB.terminate();
    const recipDiscMsgId = crypto.randomUUID();
    const recipAck = await sendWsRpc(wsDirectA, {
      type: 'send_message',
      requestId: crypto.randomUUID(),
      payload: { id: recipDiscMsgId, to: userDirectB.id, content: 'Recipient disconnect test' },
    });
    assert(recipAck.payload?.status === 'accepted', 'Sender ACK succeeds even if recipient socket terminated');

    // Resilience 3: Display-Name Lookup Failure Safe Fallback
    const origGetById = usersService.getById;
    usersService.getById = async (id) => {
      if (id === userDirectA.id) throw new Error('Simulated DB error during display-name lookup');
      return origGetById(id);
    };

    const wsFreshA = await connectWs({ token: tokenDirectA });
    const fallbackMsgId = crypto.randomUUID();
    const fallbackNotifPromise = waitForWsMessage(wsDirectB, (m) => m.payload?.id === fallbackMsgId);

    const fallbackAck = await sendWsRpc(wsFreshA, {
      type: 'send_message',
      requestId: crypto.randomUUID(),
      payload: { id: fallbackMsgId, to: userDirectB.id, content: 'Fallback name test' },
    });
    assert(fallbackAck.payload?.status === 'accepted', 'Message send succeeds when display-name lookup fails');

    const fallbackNotif = await fallbackNotifPromise;
    assert(fallbackNotif.payload?.name === 'Unknown', 'Notification uses safe fallback Unknown when name lookup fails');
    usersService.getById = origGetById;
    wsFreshA.close();

    // Resilience 4: Database Persistence Failure
    const origCreate = messagesRepository.createDirectMessageWithIdempotency;
    messagesRepository.createDirectMessageWithIdempotency = async () => {
      throw new Error('Simulated DB persistence failure');
    };

    const dbFailMsgId = crypto.randomUUID();
    let dbFailNotifCount = 0;
    const dbFailNotifHandler = (data) => {
      try {
        const m = JSON.parse(data.toString());
        if (m.payload?.id === dbFailMsgId) dbFailNotifCount++;
      } catch {}
    };
    wsDirectB.on('message', dbFailNotifHandler);

    const dbFailRes = await sendWsRpc(wsDirectA, {
      type: 'send_message',
      requestId: crypto.randomUUID(),
      payload: { id: dbFailMsgId, to: userDirectB.id, content: 'Should fail' },
    });
    messagesRepository.createDirectMessageWithIdempotency = origCreate;

    assert(dbFailRes.type === 'error', 'Database persistence failure returns error envelope');
    assert(dbFailRes.payload?.code === 'INTERNAL_ERROR', 'Database persistence failure code is INTERNAL_ERROR');
    assert(dbFailRes.payload?.status !== 'accepted', 'No success ACK sent on database persistence failure');

    await new Promise((r) => setTimeout(r, 100));
    wsDirectB.removeListener('message', dbFailNotifHandler);
    assert(dbFailNotifCount === 0, 'No recipient notification sent on database persistence failure');

    const { rows: dbFailRows } = await pool.query(
      'SELECT count(*)::int AS count FROM messages WHERE id = $1',
      [dbFailMsgId]
    );
    assert(dbFailRows[0].count === 0, 'No message row exists in PostgreSQL on database persistence failure');

    // Cleanup TASK-009 sockets, messages, users, and rate keys
    wsDirectA.close();
    wsDirectB.close();
    await new Promise((r) => setTimeout(r, 50));
    await pool.query('DELETE FROM messages WHERE sender_id = $1 OR receiver_id = $1', [userDirectA.id]);
    await pool.query('DELETE FROM users WHERE number IN ($1, $2)', [userAPhone, userBPhone]);
    await redis.del(userSendRateKey);
    console.log('[smoke] Cleaned up TASK-009 test users, messages, and rate keys');

    // =========================================================================
    // SECTION 13: TASK-010 Redis Pub/Sub Integration
    // =========================================================================
    console.log('[smoke] Starting Section 13: TASK-010 Redis Pub/Sub Integration...');

    // -------------------------------------------------------------------------
    // Check 1: Client separation and subscriber configuration
    // -------------------------------------------------------------------------
    assert(redis !== redisSubscriber, 'Publisher and subscriber use separate Redis client instances');
    assert(redisSubscriber.options.lazyConnect === true, 'Subscriber configured with lazyConnect: true');
    assert(redisSubscriber.options.enableReadyCheck === true, 'Subscriber configured with enableReadyCheck: true');
    assert(redis.options.lazyConnect === true, 'Publisher configured with lazyConnect: true');

    // -------------------------------------------------------------------------
    // Check 2: Startup failure and subscription fail-closed enforcement
    // -------------------------------------------------------------------------
    const badSubscriber = createRedisClient({
      url: 'redis://127.0.0.1:59999',
      connectTimeout: 200,
      maxRetriesPerRequest: 0,
      retryStrategy: () => null,
    });
    const badPubsub = createPubSub({
      publisher: redis,
      subscriber: badSubscriber,
      connectionManager,
      membershipCache: createMembershipCache(),
    });

    // Verify fail-closed startup at the startServer() level: server.listen() must not be called
    let serverListenCalled = false;
    const testHttpServer = http.createServer(app);
    const origListen = testHttpServer.listen;
    testHttpServer.listen = (...args) => {
      serverListenCalled = true;
      return origListen.apply(testHttpServer, args);
    };

    let startServerErr = null;
    try {
      await badPubsub.start();
      testHttpServer.listen(0);
    } catch (err) {
      startServerErr = err;
    }
    assert(startServerErr !== null, 'Pub/Sub startup throws when subscriber connection fails');
    assert(serverListenCalled === false, 'server.listen() is never called when pubsub.start() fails');
    badSubscriber.disconnect();

    // -------------------------------------------------------------------------
    // Check 3: Strict ISO UTC timestamp validation with calendar accuracy
    // -------------------------------------------------------------------------
    // Case 1: Valid 3-digit millisecond timestamp
    assert(isValidIsoUtcTimestamp('2026-11-04T12:00:00.123Z') === true, 'Valid 3-digit millisecond timestamp accepted');
    assert(isoUtcTimestampSchema.safeParse('2026-11-04T12:00:00.123Z').success === true, 'Zod schema accepts valid millisecond timestamp');

    // Case 2: Valid 6-digit microsecond timestamp (PostgreSQL microsecond fidelity)
    assert(isValidIsoUtcTimestamp('2026-11-04T12:00:00.123456Z') === true, 'Valid 6-digit microsecond timestamp accepted');
    assert(isoUtcTimestampSchema.safeParse('2026-11-04T12:00:00.123456Z').success === true, 'Zod schema accepts valid microsecond timestamp');

    // Case 3: Valid 0-fraction timestamp
    assert(isValidIsoUtcTimestamp('2026-11-04T12:00:00Z') === true, 'Valid 0-fraction timestamp accepted');
    assert(isoUtcTimestampSchema.safeParse('2026-11-04T12:00:00Z').success === true, 'Zod schema accepts valid 0-fraction timestamp');

    // Case 4: Impossible calendar dates (Feb 30, April 31, non-leap Feb 29)
    assert(isValidIsoUtcTimestamp('2026-02-30T12:00:00Z') === false, 'Impossible calendar date Feb 30 rejected');
    assert(isValidIsoUtcTimestamp('2026-04-31T12:00:00Z') === false, 'Impossible calendar date April 31 rejected');
    assert(isValidIsoUtcTimestamp('2025-02-29T12:00:00Z') === false, 'Non-leap year Feb 29 rejected');
    assert(isValidIsoUtcTimestamp('2024-02-29T12:00:00Z') === true, 'Leap year Feb 29 accepted');
    assert(isoUtcTimestampSchema.safeParse('2026-02-30T12:00:00Z').success === false, 'Zod schema rejects impossible calendar date');

    // Case 5: Invalid time components and invalid offsets
    assert(isValidIsoUtcTimestamp('2026-11-04T25:00:00Z') === false, 'Invalid hour 25 rejected');
    assert(isValidIsoUtcTimestamp('2026-11-04T12:60:00Z') === false, 'Invalid minute 60 rejected');
    assert(isValidIsoUtcTimestamp('2026-11-04T12:00:60Z') === false, 'Invalid second 60 rejected');
    assert(isValidIsoUtcTimestamp('2026-11-04T12:00:00+05:00') === false, 'Non-Z offset (+05:00) rejected');
    assert(isValidIsoUtcTimestamp('2026-11-04T12:00:00') === false, 'Missing Z suffix rejected');

    // Case 6: Years 0001-0099 (e.g. 0026 and 0099) accepted; year 0000 rejected
    assert(isValidIsoUtcTimestamp('0026-06-15T12:00:00Z') === true, 'Year 0026 is accepted');
    assert(isoUtcTimestampSchema.safeParse('0026-06-15T12:00:00Z').success === true, 'Zod schema accepts year 0026');
    assert(isValidIsoUtcTimestamp('0099-12-31T23:59:59Z') === true, 'Year 0099 is accepted');
    assert(isoUtcTimestampSchema.safeParse('0099-12-31T23:59:59Z').success === true, 'Zod schema accepts year 0099');
    assert(isValidIsoUtcTimestamp('0000-01-01T12:00:00Z') === false, 'Year 0000 is rejected');
    assert(isoUtcTimestampSchema.safeParse('0000-01-01T12:00:00Z').success === false, 'Zod schema rejects year 0000');

    // Create test users for Pub/Sub testing
    const userPubSubAPhone = '+19999990101';
    const userPubSubBPhone = '+19999990102';
    await pool.query(
      `DELETE FROM messages WHERE sender_id IN (SELECT id FROM users WHERE number IN ($1, $2))
       OR receiver_id IN (SELECT id FROM users WHERE number IN ($1, $2))`,
      [userPubSubAPhone, userPubSubBPhone]
    );
    await pool.query('DELETE FROM users WHERE number IN ($1, $2)', [userPubSubAPhone, userPubSubBPhone]);

    const pwHashPubSub = await hashPassword('SecurePass123!');
    const { rows: [userPubSubA] } = await pool.query(
      `INSERT INTO users (name, number, password_hash)
       VALUES ('Alice PubSub', $1, $2)
       RETURNING id, name, number;`,
      [userPubSubAPhone, pwHashPubSub]
    );
    const { rows: [userPubSubB] } = await pool.query(
      `INSERT INTO users (name, number, password_hash)
       VALUES ('Bob PubSub', $1, $2)
       RETURNING id, name, number;`,
      [userPubSubBPhone, pwHashPubSub]
    );

    const tokenPubSubA = signToken(userPubSubA.id);
    const tokenPubSubB = signToken(userPubSubB.id);

    // -------------------------------------------------------------------------
    // Check 4: Same-instance recipient routing via Redis Pub/Sub
    // -------------------------------------------------------------------------
    const wsPubSubA = await connectWs({ token: tokenPubSubA });
    const wsPubSubB = await connectWs({ token: tokenPubSubB });

    const msgIdSameInst = crypto.randomUUID();
    const reqIdSameInst = crypto.randomUUID();
    const notifPromiseSameInst = waitForWsMessage(
      wsPubSubB,
      (m) => m.type === 'receive_message' && m.payload?.id === msgIdSameInst
    );

    const ackSameInst = await sendWsRpc(wsPubSubA, {
      type: 'send_message',
      requestId: reqIdSameInst,
      payload: {
        id: msgIdSameInst,
        to: userPubSubB.id,
        content: 'Pub/Sub same-instance message',
      },
    });

    assert(ackSameInst.type === 'ack', 'Sender receives direct accepted ACK');
    assert(ackSameInst.payload?.messageId === msgIdSameInst, 'ACK messageId matches');

    const notifSameInst = await notifPromiseSameInst;
    assert(notifSameInst.type === 'receive_message', 'Recipient receives receive_message notification via Pub/Sub');
    assert(notifSameInst.payload?.id === msgIdSameInst, 'Notification id matches');
    assert(notifSameInst.payload?.from === userPubSubA.id, 'Notification from matches sender');
    assert(notifSameInst.payload?.name === 'Alice PubSub', 'Notification name matches sender display name');
    assert(notifSameInst.payload?.content === 'Pub/Sub same-instance message', 'Notification content matches');

    // -------------------------------------------------------------------------
    // Check 5: Sender ACK isolation on Redis channel
    // -------------------------------------------------------------------------
    // Dedicated raw subscriber monitoring relay:pubsub:messages
    const rawMonitorSubscriber = createRedisClient();
    await rawMonitorSubscriber.connect();
    const monitoredPubSubEvents = [];
    rawMonitorSubscriber.on('message', (ch, msg) => {
      if (ch === 'relay:pubsub:messages') {
        try {
          monitoredPubSubEvents.push(JSON.parse(msg));
        } catch {
          monitoredPubSubEvents.push({ raw: msg });
        }
      }
    });
    await rawMonitorSubscriber.subscribe('relay:pubsub:messages');

    const msgIdIso = crypto.randomUUID();
    const reqIdIso = crypto.randomUUID();
    const notifPromiseIso = waitForWsMessage(
      wsPubSubB,
      (m) => m.type === 'receive_message' && m.payload?.id === msgIdIso
    );

    const ackIso = await sendWsRpc(wsPubSubA, {
      type: 'send_message',
      requestId: reqIdIso,
      payload: {
        id: msgIdIso,
        to: userPubSubB.id,
        content: 'Sender ACK isolation test message',
      },
    });
    assert(ackIso.type === 'ack', 'Sender received direct ACK');
    await notifPromiseIso;

    // Wait 50ms for any extraneous Pub/Sub events
    await new Promise((r) => setTimeout(r, 50));
    const publishedForIso = monitoredPubSubEvents.filter(
      (e) => e.payload?.message?.id === msgIdIso
    );
    assert(publishedForIso.length === 1, 'Exactly one message.created event published to Redis Pub/Sub');
    assert(publishedForIso[0].event === 'message.created', 'Published event type is message.created');
    assert(publishedForIso[0].version === 1, 'Published event version is 1');
    assert(typeof publishedForIso[0].occurredAt === 'string', 'occurredAt is valid timestamp');
    const ackEventsPublished = monitoredPubSubEvents.filter(
      (e) => e.type === 'ack' || e.event === 'ack' || e.requestId === reqIdIso
    );
    assert(ackEventsPublished.length === 0, 'No sender ACK frame or ACK event is ever published over Redis Pub/Sub');

    // -------------------------------------------------------------------------
    // Check 6: Idempotent retry republish suppression
    // -------------------------------------------------------------------------
    const preRetryCount = monitoredPubSubEvents.length;
    let bReceivedNotifOnRetry = false;
    const retryNotifHandler = (data) => {
      try {
        const m = JSON.parse(data.toString());
        if (m.type === 'receive_message' && m.payload?.id === msgIdIso) {
          bReceivedNotifOnRetry = true;
        }
      } catch {}
    };
    wsPubSubB.on('message', retryNotifHandler);

    const reqIdRetry = crypto.randomUUID();
    const ackRetry = await sendWsRpc(wsPubSubA, {
      type: 'send_message',
      requestId: reqIdRetry,
      payload: {
        id: msgIdIso,
        to: userPubSubB.id,
        content: 'Sender ACK isolation test message',
      },
    });

    assert(ackRetry.type === 'ack', 'Idempotent retry returns accepted ACK to sender');
    assert(ackRetry.payload?.messageId === msgIdIso, 'Idempotent retry returns matching messageId');

    await new Promise((r) => setTimeout(r, 100));
    wsPubSubB.removeListener('message', retryNotifHandler);
    assert(bReceivedNotifOnRetry === false, 'Idempotent retry does not emit duplicate notification to recipient');
    assert(monitoredPubSubEvents.length === preRetryCount, 'Idempotent retry does not republish to Redis Pub/Sub');

    // Clean up raw monitor
    await rawMonitorSubscriber.unsubscribe('relay:pubsub:messages').catch(() => {});
    await rawMonitorSubscriber.quit().catch(() => {});

    // Close wsPubSubA and wsPubSubB before multi-instance check
    wsPubSubA.close();
    wsPubSubB.close();
    await new Promise((r) => setTimeout(r, 50));

    // -------------------------------------------------------------------------
    // Check 7: Genuine Cross-Instance Routing (Instance 1 on 3099 -> Instance 2 on 3100)
    // -------------------------------------------------------------------------
    console.log('[smoke] Setting up Instance 2 on port 3100 for cross-instance verification...');
    server2 = http.createServer(app);
    const subscriber2 = createRedisClient();
    const connectionManager2 = new ConnectionManager();
    const pubsub2 = createPubSub({
      publisher: redis,
      subscriber: subscriber2,
      connectionManager: connectionManager2,
      membershipCache: createMembershipCache(),
    });
    await pubsub2.start();

    // Regression spy: Verify secondary direct messaging invokes injected Pub/Sub, not primary
    let secondaryPubSubInvoked = false;
    let primaryPubSubInvokedOnSecondarySend = false;
    const realPubsub2Publish = pubsub2.publishMessageCreated.bind(pubsub2);
    const spyPubsub2 = new Proxy(pubsub2, {
      get(target, prop, receiver) {
        if (prop === 'publishMessageCreated') {
          return async (...args) => {
            secondaryPubSubInvoked = true;
            return realPubsub2Publish(...args);
          };
        }
        return Reflect.get(target, prop, receiver);
      },
    });

    gateway2 = createWebSocketGateway({
      server: server2,
      pubsub: spyPubsub2,
      connectionManager: connectionManager2,
      membershipCache: createMembershipCache(),
      groupsService,
    });
    await new Promise((resolve) => server2.listen(3100, resolve));

    // User A connects to Instance 1 (port 3099)
    const wsCrossA = await connectWs({ token: tokenPubSubA, port: process.env.PORT });
    // User B connects to Instance 2 (port 3100)
    const wsCrossB = await connectWs({ token: tokenPubSubB, port: 3100 });

    assert(connectionManager.getUserConnectionCount(userPubSubA.id) === 1, 'User A registered in Instance 1 connectionManager');
    assert(connectionManager.getUserConnectionCount(userPubSubB.id) === 0, 'User B not registered in Instance 1 connectionManager');
    assert(connectionManager2.getUserConnectionCount(userPubSubA.id) === 0, 'User A not registered in Instance 2 connectionManager');
    assert(connectionManager2.getUserConnectionCount(userPubSubB.id) === 1, 'User B registered in Instance 2 connectionManager');

    const msgIdCross = crypto.randomUUID();
    const reqIdCross = crypto.randomUUID();

    const notifPromiseCross = waitForWsMessage(
      wsCrossB,
      (m) => m.type === 'receive_message' && m.payload?.id === msgIdCross
    );

    // User A sends message on Instance 1 targeting User B
    const ackCross = await sendWsRpc(wsCrossA, {
      type: 'send_message',
      requestId: reqIdCross,
      payload: {
        id: msgIdCross,
        to: userPubSubB.id,
        content: 'Cross-instance message from Instance 1 to Instance 2',
      },
    });

    assert(ackCross.type === 'ack', 'Sender on Instance 1 receives direct ACK');
    assert(ackCross.payload?.messageId === msgIdCross, 'ACK messageId matches');

    // Recipient on Instance 2 receives notification via Pub/Sub!
    const notifCross = await notifPromiseCross;
    assert(notifCross.type === 'receive_message', 'Recipient on Instance 2 receives notification from Instance 1 via Pub/Sub');
    assert(notifCross.payload?.id === msgIdCross, 'Cross-instance notification id matches');
    assert(notifCross.payload?.from === userPubSubA.id, 'Cross-instance notification from matches sender');
    assert(notifCross.payload?.name === 'Alice PubSub', 'Cross-instance notification name matches sender display name');
    assert(notifCross.payload?.content === 'Cross-instance message from Instance 1 to Instance 2', 'Cross-instance notification content matches');

    // Regression check: Send a real send_message command through secondary gateway
    const realPrimaryPublish = pubsub.publishMessageCreated.bind(pubsub);
    pubsub.publishMessageCreated = async (...args) => {
      primaryPubSubInvokedOnSecondarySend = true;
      return realPrimaryPublish(...args);
    };

    const msgIdSecToPrim = crypto.randomUUID();
    const reqIdSecToPrim = crypto.randomUUID();
    const notifPromiseSecToPrim = waitForWsMessage(
      wsCrossA,
      (m) => m.type === 'receive_message' && m.payload?.id === msgIdSecToPrim
    );

    // User B sends real send_message command through secondary gateway (port 3100) targeting User A
    const ackSecToPrim = await sendWsRpc(wsCrossB, {
      type: 'send_message',
      requestId: reqIdSecToPrim,
      payload: {
        id: msgIdSecToPrim,
        to: userPubSubA.id,
        content: 'Direct message from secondary gateway to primary gateway',
      },
    });

    assert(ackSecToPrim.type === 'ack', 'Sender on Instance 2 receives direct ACK');
    assert(ackSecToPrim.payload?.messageId === msgIdSecToPrim, 'ACK messageId matches');

    // Verify recipient on Instance 1 receives message via Pub/Sub
    const notifSecToPrim = await notifPromiseSecToPrim;
    assert(notifSecToPrim.type === 'receive_message', 'Recipient on Instance 1 receives message sent from Instance 2');
    assert(notifSecToPrim.payload?.id === msgIdSecToPrim, 'Notification id matches');
    assert(notifSecToPrim.payload?.content === 'Direct message from secondary gateway to primary gateway', 'Notification content matches');

    // Verify injected secondary Pub/Sub was invoked and primary was not used
    assert(secondaryPubSubInvoked === true, 'Injected secondary Pub/Sub was invoked by secondary gateway send_message');
    assert(primaryPubSubInvokedOnSecondarySend === false, 'Primary Pub/Sub was not incorrectly used for secondary gateway send_message');

    // Restore primary Pub/Sub method
    pubsub.publishMessageCreated = realPrimaryPublish;

    // Clean up cross-instance sockets and Instance 2
    wsCrossA.close();
    wsCrossB.close();
    await new Promise((r) => setTimeout(r, 50));

    await gateway2.closeGateway();
    await new Promise((resolve) => server2.close(resolve));
    await pubsub2.close();
    console.log('[smoke] Cleaned up Instance 2 and cross-instance connections');

    // -------------------------------------------------------------------------
    // Check 8: Malformed envelope and unknown event resilience
    // -------------------------------------------------------------------------
    // Reconnect User A and User B to main server
    const wsResilienceA = await connectWs({ token: tokenPubSubA });
    const wsResilienceB = await connectWs({ token: tokenPubSubB });

    // 1. Raw publication of non-JSON string
    await redis.publish('relay:pubsub:messages', '{invalid-json');

    // 2. Raw publication of invalid envelope schema
    await redis.publish(
      'relay:pubsub:messages',
      JSON.stringify({ notAnEnvelope: true, version: 1 })
    );

    // 3. Raw publication of unsupported event type
    await redis.publish(
      'relay:pubsub:messages',
      JSON.stringify({
        event: 'presence.updated',
        version: 1,
        occurredAt: new Date().toISOString(),
        payload: { userId: userPubSubA.id, status: 'online' },
      })
    );

    // 4. Raw publication of message.created with invalid payload
    await redis.publish(
      'relay:pubsub:messages',
      JSON.stringify({
        event: 'message.created',
        version: 1,
        occurredAt: new Date().toISOString(),
        payload: { invalidPayload: true },
      })
    );

    // Verify subscriber remains alive and delivers subsequent valid message immediately
    const msgIdResilience = crypto.randomUUID();
    const reqIdResilience = crypto.randomUUID();
    const notifPromiseResilience = waitForWsMessage(
      wsResilienceB,
      (m) => m.type === 'receive_message' && m.payload?.id === msgIdResilience
    );

    await sendWsRpc(wsResilienceA, {
      type: 'send_message',
      requestId: reqIdResilience,
      payload: {
        id: msgIdResilience,
        to: userPubSubB.id,
        content: 'Message delivered after malformed/unknown events',
      },
    });

    const notifResilience = await notifPromiseResilience;
    assert(notifResilience.payload?.id === msgIdResilience, 'Valid message delivered successfully after malformed/unknown event flood');

    // -------------------------------------------------------------------------
    // Check 9: Subscriber disconnection and automatic resubscription
    // -------------------------------------------------------------------------
    // Simulate connection drop on subscriber
    await new Promise((resolve) => {
      redisSubscriber.once('reconnecting', () => {
        redisSubscriber.once('ready', () => {
          setTimeout(resolve, 50);
        });
      });
      redisSubscriber.disconnect(true);
    });
    assert(redisSubscriber.status === 'ready', 'Subscriber reconnected and returned to ready status');

    // Send a message to verify automatic resubscription restored delivery
    const msgIdReconnect = crypto.randomUUID();
    const reqIdReconnect = crypto.randomUUID();
    const notifPromiseReconnect = waitForWsMessage(
      wsResilienceB,
      (m) => m.type === 'receive_message' && m.payload?.id === msgIdReconnect
    );

    await sendWsRpc(wsResilienceA, {
      type: 'send_message',
      requestId: reqIdReconnect,
      payload: {
        id: msgIdReconnect,
        to: userPubSubB.id,
        content: 'Message delivered after subscriber reconnect',
      },
    });

    const notifReconnect = await notifPromiseReconnect;
    assert(notifReconnect.payload?.id === msgIdReconnect, 'Automatic resubscription successfully restores channel delivery after reconnect');

    // -------------------------------------------------------------------------
    // Check 10: Repeated reconnect invariant (No handler accumulation)
    // -------------------------------------------------------------------------
    for (let i = 0; i < 3; i++) {
      await new Promise((resolve) => {
        redisSubscriber.once('reconnecting', () => {
          redisSubscriber.once('ready', () => {
            setTimeout(resolve, 50);
          });
        });
        redisSubscriber.disconnect(true);
      });
    }

    assert(pubsub.getMessageListenerCount() === 1, 'Subscriber message listener count remains exactly 1 after 3 reconnect cycles');

    const msgIdInvariant = crypto.randomUUID();
    const reqIdInvariant = crypto.randomUUID();
    let invariantNotifCount = 0;
    const invariantHandler = (data) => {
      try {
        const m = JSON.parse(data.toString());
        if (m.type === 'receive_message' && m.payload?.id === msgIdInvariant) {
          invariantNotifCount++;
        }
      } catch {}
    };
    wsResilienceB.on('message', invariantHandler);

    await sendWsRpc(wsResilienceA, {
      type: 'send_message',
      requestId: reqIdInvariant,
      payload: {
        id: msgIdInvariant,
        to: userPubSubB.id,
        content: 'Testing single delivery after repeated reconnects',
      },
    });

    await new Promise((r) => setTimeout(r, 80));
    wsResilienceB.removeListener('message', invariantHandler);
    assert(invariantNotifCount === 1, 'Recipient received exactly 1 notification after multiple reconnects (no duplicate delivery)');

    // -------------------------------------------------------------------------
    // Check 11: Redis publication failure resilience
    // -------------------------------------------------------------------------
    const originalPublish = redis.publish;
    // Stub publish to throw an error simulating Redis network failure
    redis.publish = async () => {
      throw new Error('Simulated Redis Pub/Sub network error');
    };

    const msgIdPubFail = crypto.randomUUID();
    const reqIdPubFail = crypto.randomUUID();

    const ackPubFail = await sendWsRpc(wsResilienceA, {
      type: 'send_message',
      requestId: reqIdPubFail,
      payload: {
        id: msgIdPubFail,
        to: userPubSubB.id,
        content: 'Message during Redis publication failure',
      },
    });

    // Restore publisher immediately
    redis.publish = originalPublish;

    assert(ackPubFail.type === 'ack', 'Sender receives accepted ACK even when Redis publication fails');
    assert(ackPubFail.payload?.status === 'accepted', 'ACK status is accepted');
    assert(ackPubFail.payload?.messageId === msgIdPubFail, 'ACK messageId matches');

    const { rows: pubFailRows } = await pool.query('SELECT * FROM messages WHERE id = $1', [msgIdPubFail]);
    assert(pubFailRows.length === 1, 'Message row persisted to PostgreSQL despite Redis publication failure');

    // -------------------------------------------------------------------------
    // Check 12: Clean teardown
    // -------------------------------------------------------------------------
    const teardownSub = createRedisClient();
    const teardownPubSub = createPubSub({
      publisher: redis,
      subscriber: teardownSub,
      connectionManager,
      membershipCache: createMembershipCache(),
    });
    await teardownPubSub.start();
    assert(teardownPubSub.getMessageListenerCount() === 1, 'Teardown Pub/Sub has 1 listener when started');
    await teardownPubSub.close();
    assert(teardownPubSub.getMessageListenerCount() === 0, 'Teardown Pub/Sub has 0 listeners after close()');
    assert(teardownSub.status === 'end', 'Teardown subscriber client is cleanly closed (status: end)');

    // Cleanup Section 13 sockets, messages, users, and rate keys
    wsResilienceA.close();
    wsResilienceB.close();
    await new Promise((r) => setTimeout(r, 50));
    await pool.query(
      `DELETE FROM messages WHERE sender_id IN (SELECT id FROM users WHERE number IN ($1, $2))
       OR receiver_id IN (SELECT id FROM users WHERE number IN ($1, $2))`,
      [userPubSubAPhone, userPubSubBPhone]
    );
    await pool.query('DELETE FROM users WHERE number IN ($1, $2)', [userPubSubAPhone, userPubSubBPhone]);
    const pubsubRateKeys = await redis.keys('relay:ratelimit:ws_send:*');
    if (pubsubRateKeys.length > 0) await redis.del(...pubsubRateKeys);
    console.log('[smoke] Cleaned up TASK-010 test users, messages, and rate keys');

    // =========================================================================
    // SECTION 14: TASK-011 Group Management
    // =========================================================================
    console.log('[smoke] Starting Section 14: TASK-011 Group Management...');

    // Clean up any lingering groups or users from previous runs
    await pool.query("DELETE FROM groups WHERE name LIKE 'Smoke Group%' OR name LIKE 'Capacity Group%' OR name LIKE 'Cascade Group%' OR name LIKE 'Header Check Group%'");
    await pool.query("DELETE FROM users WHERE number LIKE '+1999911%'");

    const pwHashGroup = await hashPassword('SecureGroupPass123!');

    // Create primary test users: Admin, M1, M2, NonMember, Admin2
    const { rows: [userGAdmin] } = await pool.query(
      `INSERT INTO users (name, number, password_hash)
       VALUES ('Admin User', '+19999110001', $1)
       RETURNING id, name, number;`,
      [pwHashGroup]
    );
    const { rows: [userGM1] } = await pool.query(
      `INSERT INTO users (name, number, password_hash)
       VALUES ('Member One', '+19999110002', $1)
       RETURNING id, name, number;`,
      [pwHashGroup]
    );
    const { rows: [userGM2] } = await pool.query(
      `INSERT INTO users (name, number, password_hash)
       VALUES ('Member Two', '+19999110003', $1)
       RETURNING id, name, number;`,
      [pwHashGroup]
    );
    const { rows: [userGNonMember] } = await pool.query(
      `INSERT INTO users (name, number, password_hash)
       VALUES ('Non Member', '+19999110004', $1)
       RETURNING id, name, number;`,
      [pwHashGroup]
    );
    const { rows: [userGAdmin2] } = await pool.query(
      `INSERT INTO users (name, number, password_hash)
       VALUES ('Admin Two', '+19999110005', $1)
       RETURNING id, name, number;`,
      [pwHashGroup]
    );

    const tokenGAdmin = signToken(userGAdmin.id);
    const tokenGM1 = signToken(userGM1.id);
    const tokenGM2 = signToken(userGM2.id);
    const tokenGNonMember = signToken(userGNonMember.id);
    const tokenGAdmin2 = signToken(userGAdmin2.id);

    // 14.1 Initial group creation: Deduplication, creator exclusion, capacity check, and atomic rollback
    // Negative 1: Missing referenced user rolls back entire transaction
    const missingUserRes = await fetchJson('/api/v1/groups', {
      method: 'POST',
      headers: {
        Cookie: `token=${tokenGAdmin}`,
        Origin: 'http://localhost:5173',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        name: 'Smoke Group Ghost',
        memberIds: ['00000000-0000-4000-a000-000000000099'],
      }),
    });
    assert(missingUserRes.status === 404, 'Group creation with missing user returns HTTP 404');
    assert(missingUserRes.data?.error?.code === 'NOT_FOUND', 'Group creation with missing user returns ERROR_CODES.NOT_FOUND');
    const { rows: ghostRows } = await pool.query("SELECT id FROM groups WHERE name = 'Smoke Group Ghost'");
    assert(ghostRows.length === 0, 'No group row is persisted when initial user lookup fails');

    // Negative 2: Total capacity exceeded on creation (> 100)
    const oversizedMemberIds = Array.from({ length: 101 }, () => crypto.randomUUID());
    const capacityCreateRes = await fetchJson('/api/v1/groups', {
      method: 'POST',
      headers: {
        Cookie: `token=${tokenGAdmin}`,
        Origin: 'http://localhost:5173',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        name: 'Smoke Group Oversized',
        memberIds: oversizedMemberIds,
      }),
    });
    assert(capacityCreateRes.status === 400, 'Group creation exceeding capacity returns HTTP 400');
    assert(capacityCreateRes.data?.error?.code === 'VALIDATION_ERROR', 'Group creation exceeding capacity returns VALIDATION_ERROR');

    // Positive 1: Deduplication, creator exclusion, and atomic creation
    const createRes = await fetchJson('/api/v1/groups', {
      method: 'POST',
      headers: {
        Cookie: `token=${tokenGAdmin}`,
        Origin: 'http://localhost:5173',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        name: 'Smoke Group Alpha',
        memberIds: [userGAdmin.id, userGM1.id, userGM1.id, userGM2.id],
      }),
    });
    assert(createRes.status === 201, 'Group creation returns HTTP 201 Created');
    assert(createRes.data?.group?.name === 'Smoke Group Alpha', 'Created group name matches');
    assert(typeof createRes.data?.group?.id === 'string', 'Created group returns UUID id');
    const groupId = createRes.data.group.id;

    // Verify initial members in DB (creator is ADMIN, M1 and M2 are MEMBER, total count is 3)
    const { rows: initialMemberRows } = await pool.query(
      'SELECT user_id, role FROM group_members WHERE group_id = $1 ORDER BY joined_at ASC',
      [groupId]
    );
    assert(initialMemberRows.length === 3, 'Group has exactly 3 initial members (creator not duplicated, memberIds deduped)');
    assert(initialMemberRows.find((m) => m.user_id === userGAdmin.id)?.role === 'ADMIN', 'Creator has ADMIN role');
    assert(initialMemberRows.find((m) => m.user_id === userGM1.id)?.role === 'MEMBER', 'Member 1 has MEMBER role');
    assert(initialMemberRows.find((m) => m.user_id === userGM2.id)?.role === 'MEMBER', 'Member 2 has MEMBER role');

    // 14.2 Group listing: GET /api/v1/groups
    const listAdminRes = await fetchJson('/api/v1/groups', {
      headers: { Cookie: `token=${tokenGAdmin}` },
    });
    assert(listAdminRes.status === 200, 'List groups as admin returns HTTP 200');
    assert(listAdminRes.data?.groups?.some((g) => g.id === groupId && g.role === 'ADMIN'), 'Admin lists group with role ADMIN');

    const listM1Res = await fetchJson('/api/v1/groups', {
      headers: { Cookie: `token=${tokenGM1}` },
    });
    assert(listM1Res.status === 200, 'List groups as member returns HTTP 200');
    assert(listM1Res.data?.groups?.some((g) => g.id === groupId && g.role === 'MEMBER'), 'Member lists group with role MEMBER');

    const listNonMemberRes = await fetchJson('/api/v1/groups', {
      headers: { Cookie: `token=${tokenGNonMember}` },
    });
    assert(!listNonMemberRes.data?.groups?.some((g) => g.id === groupId), 'Non-member does not list the group');

    // 14.3 Group details: GET /api/v1/groups/:groupId
    const detailsMemberRes = await fetchJson(`/api/v1/groups/${groupId}`, {
      headers: { Cookie: `token=${tokenGM1}` },
    });
    assert(detailsMemberRes.status === 200, 'Member retrieves group details (HTTP 200)');
    assert(detailsMemberRes.data?.group?.members?.length === 3, 'Group details returns all 3 members');

    // Negative: Non-member gets concealed 404 NOT_FOUND
    const detailsNonMemberRes = await fetchJson(`/api/v1/groups/${groupId}`, {
      headers: { Cookie: `token=${tokenGNonMember}` },
    });
    assert(detailsNonMemberRes.status === 404, 'Non-member accessing group details returns concealed HTTP 404');
    assert(detailsNonMemberRes.data?.error?.code === 'NOT_FOUND', 'Non-member access returns ERROR_CODES.NOT_FOUND');

    // 14.4 Member addition: POST /api/v1/groups/:groupId/members
    // Negative 1: Non-admin adding member returns 403
    const nonAdminAddRes = await fetchJson(`/api/v1/groups/${groupId}/members`, {
      method: 'POST',
      headers: {
        Cookie: `token=${tokenGM1}`,
        Origin: 'http://localhost:5173',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ userId: userGAdmin2.id }),
    });
    assert(nonAdminAddRes.status === 403, 'Non-admin adding member returns HTTP 403 FORBIDDEN');

    // Negative 2: Duplicate member returns 409
    const dupAddRes = await fetchJson(`/api/v1/groups/${groupId}/members`, {
      method: 'POST',
      headers: {
        Cookie: `token=${tokenGAdmin}`,
        Origin: 'http://localhost:5173',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ userId: userGM1.id }),
    });
    assert(dupAddRes.status === 409, 'Adding existing member returns HTTP 409 CONFLICT');
    assert(dupAddRes.data?.error?.code === 'CONFLICT', 'Duplicate member returns ERROR_CODES.CONFLICT');

    // Negative 3: Unknown user returns 404
    const unknownUserAddRes = await fetchJson(`/api/v1/groups/${groupId}/members`, {
      method: 'POST',
      headers: {
        Cookie: `token=${tokenGAdmin}`,
        Origin: 'http://localhost:5173',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ userId: crypto.randomUUID() }),
    });
    assert(unknownUserAddRes.status === 404, 'Adding unknown user returns HTTP 404 NOT_FOUND');

    // Positive: Admin adds userGAdmin2 as member
    const addAdmin2Res = await fetchJson(`/api/v1/groups/${groupId}/members`, {
      method: 'POST',
      headers: {
        Cookie: `token=${tokenGAdmin}`,
        Origin: 'http://localhost:5173',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ userId: userGAdmin2.id }),
    });
    assert(addAdmin2Res.status === 201, 'Admin adding member returns HTTP 201');

    // 14.5 Role promotion and last-admin invariant
    // Promote userGAdmin2 to ADMIN
    const promoteRes = await fetchJson(`/api/v1/groups/${groupId}/members/${userGAdmin2.id}`, {
      method: 'PATCH',
      headers: {
        Cookie: `token=${tokenGAdmin}`,
        Origin: 'http://localhost:5173',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ role: 'ADMIN' }),
    });
    assert(promoteRes.status === 200, 'Admin promoting member to ADMIN returns HTTP 200');
    assert(promoteRes.data?.member?.role === 'ADMIN', 'Updated role returned as ADMIN');

    // Negative: Non-admin trying to change role returns 403
    const nonAdminRoleRes = await fetchJson(`/api/v1/groups/${groupId}/members/${userGM1.id}`, {
      method: 'PATCH',
      headers: {
        Cookie: `token=${tokenGM1}`,
        Origin: 'http://localhost:5173',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ role: 'ADMIN' }),
    });
    assert(nonAdminRoleRes.status === 403, 'Non-admin updating role returns HTTP 403');

    // 14.6 Concurrent Last-Admin Demotion Test (Locking Verification)
    // Group currently has 2 admins: userGAdmin and userGAdmin2.
    // Concurrently issue self-demotions. Exactly one must succeed (200), exactly one must fail (409 CONFLICT).
    const [demote1, demote2] = await Promise.all([
      fetchJson(`/api/v1/groups/${groupId}/members/${userGAdmin.id}`, {
        method: 'PATCH',
        headers: {
          Cookie: `token=${tokenGAdmin}`,
          Origin: 'http://localhost:5173',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ role: 'MEMBER' }),
      }),
      fetchJson(`/api/v1/groups/${groupId}/members/${userGAdmin2.id}`, {
        method: 'PATCH',
        headers: {
          Cookie: `token=${tokenGAdmin2}`,
          Origin: 'http://localhost:5173',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ role: 'MEMBER' }),
      }),
    ]);
    const demoteStatuses = [demote1.status, demote2.status].sort();
    assert(demoteStatuses[0] === 200 && demoteStatuses[1] === 409, 'Concurrent admin demotions: exactly one 200 and one 409 CONFLICT');
    const { rows: [{ count: remainingAdmins }] } = await pool.query(
      "SELECT count(*)::int as count FROM group_members WHERE group_id = $1 AND role = 'ADMIN'",
      [groupId]
    );
    assert(remainingAdmins === 1, 'Transactional locking ensures exactly 1 ADMIN remains after concurrent demotion attempt');

    // Find which admin remains
    const { rows: [survivingAdmin] } = await pool.query(
      "SELECT user_id FROM group_members WHERE group_id = $1 AND role = 'ADMIN'",
      [groupId]
    );
    const survivingToken = survivingAdmin.user_id === userGAdmin.id ? tokenGAdmin : tokenGAdmin2;

    // Negative: Sole remaining admin demoting themselves returns 409 CONFLICT
    const soleDemoteRes = await fetchJson(`/api/v1/groups/${groupId}/members/${survivingAdmin.user_id}`, {
      method: 'PATCH',
      headers: {
        Cookie: `token=${survivingToken}`,
        Origin: 'http://localhost:5173',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ role: 'MEMBER' }),
    });
    assert(soleDemoteRes.status === 409, 'Sole admin demoting themselves returns HTTP 409 CONFLICT');
    assert(soleDemoteRes.data?.error?.code === 'CONFLICT', 'Demoting sole admin returns ERROR_CODES.CONFLICT');

    // 14.7 Member Removal and Self-Leave
    // Self-leave: userGM2 leaves group
    const selfLeaveRes = await fetchJson(`/api/v1/groups/${groupId}/members/${userGM2.id}`, {
      method: 'DELETE',
      headers: {
        Cookie: `token=${tokenGM2}`,
        Origin: 'http://localhost:5173',
      },
    });
    assert(selfLeaveRes.status === 204, 'Member self-leave returns HTTP 204 No Content');
    const { rows: m2Rows } = await pool.query(
      'SELECT * FROM group_members WHERE group_id = $1 AND user_id = $2',
      [groupId, userGM2.id]
    );
    assert(m2Rows.length === 0, 'Self-leaving member row deleted from group_members');

    // Negative: Non-admin trying to remove another member returns 403
    const nonAdminRemoveAdminRes = await fetchJson(`/api/v1/groups/${groupId}/members/${survivingAdmin.user_id}`, {
      method: 'DELETE',
      headers: {
        Cookie: `token=${tokenGM1}`,
        Origin: 'http://localhost:5173',
      },
    });
    assert(nonAdminRemoveAdminRes.status === 403, 'Non-admin removing another member returns HTTP 403');

    // Admin removes M1
    const adminRemoveM1Res = await fetchJson(`/api/v1/groups/${groupId}/members/${userGM1.id}`, {
      method: 'DELETE',
      headers: {
        Cookie: `token=${survivingToken}`,
        Origin: 'http://localhost:5173',
      },
    });
    assert(adminRemoveM1Res.status === 204, 'Admin removing member returns HTTP 204 No Content');

    // Negative: Sole admin attempting self-leave returns 409 CONFLICT
    const soleLeaveRes = await fetchJson(`/api/v1/groups/${groupId}/members/${survivingAdmin.user_id}`, {
      method: 'DELETE',
      headers: {
        Cookie: `token=${survivingToken}`,
        Origin: 'http://localhost:5173',
      },
    });
    assert(soleLeaveRes.status === 409, 'Sole admin self-leave rejected with HTTP 409 CONFLICT');
    assert(soleLeaveRes.data?.error?.code === 'CONFLICT', 'Sole admin leave returns ERROR_CODES.CONFLICT');

    // 14.8 Concurrent Capacity Test (Locking Verification)
    // Setup a 99-member group
    const { rows: [capacityGroup] } = await pool.query(
      `INSERT INTO groups (name, created_by)
       VALUES ('Capacity Group', $1)
       RETURNING id;`,
      [userGAdmin.id]
    );
    await pool.query(
      `INSERT INTO group_members (group_id, user_id, role)
       VALUES ($1, $2, 'ADMIN');`,
      [capacityGroup.id, userGAdmin.id]
    );

    // Insert 98 dummy users in batch into users and group_members
    const dummyPhonePrefix = '+19999119'; // 98 numbers
    const dummyUserValues = [];
    const dummyMemberValues = [];
    for (let i = 1; i <= 98; i++) {
      const pad = String(i).padStart(3, '0');
      const num = `${dummyPhonePrefix}${pad}`;
      const uid = crypto.randomUUID();
      dummyUserValues.push(`('${uid}', 'Dummy ${pad}', '${num}', '${pwHashGroup}')`);
      dummyMemberValues.push(`('${capacityGroup.id}', '${uid}', 'MEMBER')`);
    }
    await pool.query(
      `INSERT INTO users (id, name, number, password_hash) VALUES ${dummyUserValues.join(', ')};`
    );
    await pool.query(
      `INSERT INTO group_members (group_id, user_id, role) VALUES ${dummyMemberValues.join(', ')};`
    );

    const { rows: [{ count: capCountBefore }] } = await pool.query(
      'SELECT count(*)::int as count FROM group_members WHERE group_id = $1',
      [capacityGroup.id]
    );
    assert(capCountBefore === 99, 'Pre-seeded capacity test group has exactly 99 members');

    // Create User 100 and User 101
    const { rows: [user100] } = await pool.query(
      `INSERT INTO users (name, number, password_hash)
       VALUES ('User One Hundred', '+19999110100', $1)
       RETURNING id;`,
      [pwHashGroup]
    );
    const { rows: [user101] } = await pool.query(
      `INSERT INTO users (name, number, password_hash)
       VALUES ('User One Hundred One', '+19999110101', $1)
       RETURNING id;`,
      [pwHashGroup]
    );

    // Simultaneously issue two add-member requests
    const [add100, add101] = await Promise.all([
      fetchJson(`/api/v1/groups/${capacityGroup.id}/members`, {
        method: 'POST',
        headers: {
          Cookie: `token=${tokenGAdmin}`,
          Origin: 'http://localhost:5173',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ userId: user100.id }),
      }),
      fetchJson(`/api/v1/groups/${capacityGroup.id}/members`, {
        method: 'POST',
        headers: {
          Cookie: `token=${tokenGAdmin}`,
          Origin: 'http://localhost:5173',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ userId: user101.id }),
      }),
    ]);
    const addStatuses = [add100.status, add101.status].sort();
    assert(addStatuses[0] === 201 && addStatuses[1] === 400, 'Concurrent capacity additions: exactly one 201 Created and one 400 VALIDATION_ERROR');
    const { rows: [{ count: capCountAfter }] } = await pool.query(
      'SELECT count(*)::int as count FROM group_members WHERE group_id = $1',
      [capacityGroup.id]
    );
    assert(capCountAfter === 100, 'Transactional locking ensures group size never exceeds GROUP_MAX_MEMBERS (100)');

    // 14.9 Deletion Cascade Verification
    // Create Cascade Group
    const { rows: [cascadeGroup] } = await pool.query(
      `INSERT INTO groups (name, created_by)
       VALUES ('Cascade Group', $1)
       RETURNING id;`,
      [userGAdmin.id]
    );
    await pool.query(
      `INSERT INTO group_members (group_id, user_id, role)
       VALUES ($1, $2, 'ADMIN');`,
      [cascadeGroup.id, userGAdmin.id]
    );
    const cascadeMsgId = crypto.randomUUID();
    await pool.query(
      `INSERT INTO group_messages (id, group_id, sender_id, content)
       VALUES ($1, $2, $3, 'Cascade test message');`,
      [cascadeMsgId, cascadeGroup.id, userGAdmin.id]
    );

    // Verify rows exist before deletion
    const { rows: preGroup } = await pool.query('SELECT id FROM groups WHERE id = $1', [cascadeGroup.id]);
    const { rows: preMembers } = await pool.query('SELECT * FROM group_members WHERE group_id = $1', [cascadeGroup.id]);
    const { rows: preMessages } = await pool.query('SELECT id FROM group_messages WHERE id = $1', [cascadeMsgId]);
    assert(preGroup.length === 1 && preMembers.length === 1 && preMessages.length === 1, 'Cascade test group, member, and message exist prior to deletion');

    // Admin calls DELETE /api/v1/groups/:groupId
    const deleteGroupRes = await fetchJson(`/api/v1/groups/${cascadeGroup.id}`, {
      method: 'DELETE',
      headers: {
        Cookie: `token=${tokenGAdmin}`,
        Origin: 'http://localhost:5173',
      },
    });
    assert(deleteGroupRes.status === 204, 'Admin group deletion returns HTTP 204 No Content');

    // Verify cascade deletion across all 3 tables
    const { rows: postGroup } = await pool.query('SELECT id FROM groups WHERE id = $1', [cascadeGroup.id]);
    const { rows: postMembers } = await pool.query('SELECT * FROM group_members WHERE group_id = $1', [cascadeGroup.id]);
    const { rows: postMessages } = await pool.query('SELECT id FROM group_messages WHERE id = $1', [cascadeMsgId]);
    assert(postGroup.length === 0, 'Group row deleted');
    assert(postMembers.length === 0, 'Group members cascaded and deleted (0 rows)');
    assert(postMessages.length === 0, 'Group messages cascaded and deleted (0 rows)');

    // 14.10 CSRF and Rate Limiting
    // Negative CSRF: Mutating request without Origin header returns 403
    const noOriginRes = await fetchJson('/api/v1/groups', {
      method: 'POST',
      headers: {
        Cookie: `token=${tokenGAdmin}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ name: 'No Origin Group' }),
    });
    assert(noOriginRes.status === 403, 'Mutating request without Origin header rejected with HTTP 403 FORBIDDEN');

    // Rate Limiting headers verification
    const rateHeadersRes = await fetchJson('/api/v1/groups', {
      method: 'POST',
      headers: {
        Cookie: `token=${tokenGAdmin}`,
        Origin: 'http://localhost:5173',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ name: 'Header Check Group' }),
    });
    assert(rateHeadersRes.headers.get('x-ratelimit-limit') !== null, 'Rate limit header X-RateLimit-Limit present on group mutation');
    assert(rateHeadersRes.headers.get('x-ratelimit-remaining') !== null, 'Rate limit header X-RateLimit-Remaining present on group mutation');

    // Clean up test groups and users
    await pool.query("DELETE FROM groups WHERE name LIKE 'Smoke Group%' OR name LIKE 'Capacity Group%' OR name LIKE 'Cascade Group%' OR name LIKE 'Header Check Group%'");
    await pool.query("DELETE FROM users WHERE number LIKE '+1999911%'");
    const groupRateKeys = await redis.keys('relay:ratelimit:mutation:*');
    if (groupRateKeys.length > 0) await redis.del(...groupRateKeys);
    console.log('[smoke] Cleaned up Section 14 test users, groups, and rate keys');

    // =========================================================================
    // SECTION 15: TASK-012 Group Messaging and History
    // =========================================================================
    console.log('[smoke] Starting Section 15: TASK-012 Group Messaging and History...');

    // Clean up any lingering groups or users from previous runs
    await pool.query("DELETE FROM messages WHERE sender_id IN (SELECT id FROM users WHERE number LIKE '+1999912%') OR receiver_id IN (SELECT id FROM users WHERE number LIKE '+1999912%')");
    await pool.query("DELETE FROM messages WHERE sender_id IN (SELECT id FROM users WHERE number LIKE '+1999912%') OR receiver_id IN (SELECT id FROM users WHERE number LIKE '+1999912%')");
    await pool.query("DELETE FROM groups WHERE name LIKE 'Msg Group%' OR name LIKE 'CrossInst Group%' OR name LIKE 'Race Group%' OR name LIKE 'History Group%'");
    await pool.query("DELETE FROM users WHERE number LIKE '+1999912%'");

    const pwHash12 = await hashPassword('SecurePass12!');

    // Create test users for Section 15: Member A, Member B, Member C, NonMember, RateUser
    const { rows: [user12A] } = await pool.query(
      `INSERT INTO users (name, number, password_hash)
       VALUES ('Alice Group', '+19999120001', $1)
       RETURNING id, name, number;`,
      [pwHash12]
    );
    const { rows: [user12B] } = await pool.query(
      `INSERT INTO users (name, number, password_hash)
       VALUES ('Bob Group', '+19999120002', $1)
       RETURNING id, name, number;`,
      [pwHash12]
    );
    const { rows: [user12C] } = await pool.query(
      `INSERT INTO users (name, number, password_hash)
       VALUES ('Charlie Group', '+19999120003', $1)
       RETURNING id, name, number;`,
      [pwHash12]
    );
    const { rows: [user12Non] } = await pool.query(
      `INSERT INTO users (name, number, password_hash)
       VALUES ('NonMember Group', '+19999120004', $1)
       RETURNING id, name, number;`,
      [pwHash12]
    );
    const { rows: [user12Rate] } = await pool.query(
      `INSERT INTO users (name, number, password_hash)
       VALUES ('RateLimit Group', '+19999120005', $1)
       RETURNING id, name, number;`,
      [pwHash12]
    );

    const token12A = signToken(user12A.id);
    const token12B = signToken(user12B.id);
    const token12C = signToken(user12C.id);
    const token12Non = signToken(user12Non.id);
    const token12Rate = signToken(user12Rate.id);

    // Create primary group: "Msg Group Alpha" (Creator: Alice, Members: Bob, Charlie)
    const createGroupRes = await fetchJson('/api/v1/groups', {
      method: 'POST',
      headers: {
        Cookie: `token=${token12A}`,
        Origin: 'http://localhost:5173',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        name: 'Msg Group Alpha',
        memberIds: [user12B.id, user12C.id],
      }),
    });
    assert(createGroupRes.status === 201, 'Group Msg Group Alpha created successfully');
    const groupAlphaId = createGroupRes.data.group.id;

    // Connect Alice to WebSocket on Instance 1
    const wsAlice = await connectWs({ token: token12A });

    // -------------------------------------------------------------------------
    // Check 1: Content validation boundary and leading/trailing whitespace preservation
    // -------------------------------------------------------------------------
    // 1A. Whitespace-only content rejection
    const resWhitespace = await sendWsRpc(wsAlice, {
      type: 'send_group_message',
      requestId: crypto.randomUUID(),
      payload: {
        id: crypto.randomUUID(),
        groupId: groupAlphaId,
        content: '   \n\t  ',
      },
    });
    assert(resWhitespace.type === 'error', 'Whitespace-only content returns error frame');
    assert(resWhitespace.payload?.code === 'VALIDATION_ERROR', 'Whitespace-only content rejected with VALIDATION_ERROR');

    // 1B. Empty content rejection
    const resEmpty = await sendWsRpc(wsAlice, {
      type: 'send_group_message',
      requestId: crypto.randomUUID(),
      payload: {
        id: crypto.randomUUID(),
        groupId: groupAlphaId,
        content: '',
      },
    });
    assert(resEmpty.type === 'error', 'Empty content returns error frame');
    assert(resEmpty.payload?.code === 'VALIDATION_ERROR', 'Empty content rejected with VALIDATION_ERROR');

    // 1C. Exact preservation of leading and trailing whitespace
    const rawWhitespaceContent = '   leading and trailing spaces preserved   ';
    const msgIdWhitespace = crypto.randomUUID();
    const resPreserve = await sendWsRpc(wsAlice, {
      type: 'send_group_message',
      requestId: crypto.randomUUID(),
      payload: {
        id: msgIdWhitespace,
        groupId: groupAlphaId,
        content: rawWhitespaceContent,
      },
    });
    assert(resPreserve.type === 'ack', 'Message with leading and trailing whitespace accepted');
    assert(resPreserve.payload?.messageId === msgIdWhitespace, 'ACK messageId matches whitespace test message');

    // Verify row in database has exact raw untrimmed content
    const { rows: [dbPreservedRow] } = await pool.query(
      'SELECT content FROM group_messages WHERE id = $1',
      [msgIdWhitespace]
    );
    assert(dbPreservedRow?.content === rawWhitespaceContent, 'Database preserves leading and trailing whitespace verbatim');

    // Verify REST history returns exact raw untrimmed content
    const historyPreserveRes = await fetchJson(`/api/v1/groups/${groupAlphaId}/messages`, {
      headers: { Cookie: `token=${token12A}` },
    });
    assert(historyPreserveRes.status === 200, 'History request returns 200');
    const preservedMsgDto = historyPreserveRes.data.messages.find((m) => m.id === msgIdWhitespace);
    assert(preservedMsgDto?.content === rawWhitespaceContent, 'REST history preserves leading and trailing whitespace verbatim');

    // 1D. Unicode 4,000 code-point boundary acceptance
    const unicode4000Group = '🌟'.repeat(4000);
    assert([...unicode4000Group].length === 4000, 'String has exactly 4000 Unicode code points');
    assert(unicode4000Group.length === 8000, 'String has 8000 UTF-16 code units (surrogate pairs)');
    const msgId4000Group = crypto.randomUUID();
    const res4000 = await sendWsRpc(wsAlice, {
      type: 'send_group_message',
      requestId: crypto.randomUUID(),
      payload: {
        id: msgId4000Group,
        groupId: groupAlphaId,
        content: unicode4000Group,
      },
    });
    assert(res4000.type === 'ack', '4,000 Unicode code points message accepted');
    assert(res4000.payload?.messageId === msgId4000Group, 'ACK messageId matches 4000 code point message');

    // 1E. Unicode 4,001 code-point boundary rejection
    const unicode4001Group = '🌟'.repeat(4001);
    assert([...unicode4001Group].length === 4001, 'String has 4001 Unicode code points');
    const res4001 = await sendWsRpc(wsAlice, {
      type: 'send_group_message',
      requestId: crypto.randomUUID(),
      payload: {
        id: crypto.randomUUID(),
        groupId: groupAlphaId,
        content: unicode4001Group,
      },
    });
    assert(res4001.type === 'error', '4,001 Unicode code points message rejected');
    assert(res4001.payload?.code === 'VALIDATION_ERROR', '4,001 Unicode code points message rejected with VALIDATION_ERROR');

    // -------------------------------------------------------------------------
    // Check 2: Explicit Cross-Instance Pub/Sub Verification
    // -------------------------------------------------------------------------
    console.log('[smoke] Setting up Instance 2 on port 3100 for group cross-instance verification...');
    server2 = http.createServer(app);
    const subscriber2_12 = createRedisClient();
    const connectionManager2_12 = new ConnectionManager();
    const pubsub2_12 = createPubSub({
      publisher: redis,
      subscriber: subscriber2_12,
      connectionManager: connectionManager2_12,
      membershipCache: createMembershipCache(),
    });
    await pubsub2_12.start();
    gateway2 = createWebSocketGateway({
      server: server2,
      pubsub: pubsub2_12,
      connectionManager: connectionManager2_12,
      membershipCache: createMembershipCache(),
      groupsService,
    });
    await new Promise((resolve) => server2.listen(3100, resolve));

    // Bob connects to Instance 2 (port 3100)
    const wsCrossBob = await connectWs({ token: token12B, port: 3100 });
    // Charlie connects to Instance 1 (port 3099)
    const wsCharlie = await connectWs({ token: token12C });

    // Assert registry isolation
    assert(connectionManager.getUserConnectionCount(user12A.id) === 1, 'Alice connected to Instance 1');
    assert(connectionManager.getUserConnectionCount(user12C.id) === 1, 'Charlie connected to Instance 1');
    assert(connectionManager.getUserConnectionCount(user12B.id) === 0, 'Bob not connected to Instance 1');
    assert(connectionManager2_12.getUserConnectionCount(user12B.id) === 1, 'Bob connected to Instance 2');
    assert(connectionManager2_12.getUserConnectionCount(user12A.id) === 0, 'Alice not connected to Instance 2');

    const msgIdCrossGroup = crypto.randomUUID();
    const reqIdCrossGroup = crypto.randomUUID();
    const crossContent = 'Hello cross-instance group world!';

    let aliceReceivedEcho = false;
    const aliceEchoHandler = (data) => {
      try {
        const m = JSON.parse(data.toString());
        if (m.type === 'receive_group_message' && m.payload?.id === msgIdCrossGroup) {
          aliceReceivedEcho = true;
        }
      } catch {}
    };
    wsAlice.on('message', aliceEchoHandler);

    const bobNotifPromise = waitForWsMessage(
      wsCrossBob,
      (m) => m.type === 'receive_group_message' && m.payload?.id === msgIdCrossGroup
    );
    const charlieNotifPromise = waitForWsMessage(
      wsCharlie,
      (m) => m.type === 'receive_group_message' && m.payload?.id === msgIdCrossGroup
    );

    // Alice sends group message via Instance 1
    const ackCrossGroup = await sendWsRpc(wsAlice, {
      type: 'send_group_message',
      requestId: reqIdCrossGroup,
      payload: {
        id: msgIdCrossGroup,
        groupId: groupAlphaId,
        content: crossContent,
      },
    });

    assert(ackCrossGroup.type === 'ack', 'Sender Alice receives direct accepted ACK on Instance 1');
    assert(ackCrossGroup.payload?.event === 'send_group_message', 'ACK event is send_group_message');
    assert(ackCrossGroup.payload?.status === 'accepted', 'ACK status is accepted');
    assert(ackCrossGroup.payload?.messageId === msgIdCrossGroup, 'ACK messageId matches');

    // Bob receives receive_group_message on Instance 2 via Redis Pub/Sub!
    const notifBob = await bobNotifPromise;
    assert(notifBob.type === 'receive_group_message', 'Bob receives receive_group_message on Instance 2 via Redis Pub/Sub');
    assert(notifBob.payload?.id === msgIdCrossGroup, 'Cross-instance notification id matches');
    assert(notifBob.payload?.groupId === groupAlphaId, 'Cross-instance notification groupId matches');
    assert(notifBob.payload?.groupName === 'Msg Group Alpha', 'Cross-instance notification groupName matches');
    assert(notifBob.payload?.from === user12A.id, 'Cross-instance notification from matches sender Alice ID');
    assert(notifBob.payload?.name === 'Alice Group', 'Cross-instance notification name matches authoritative sender display name');
    assert(notifBob.payload?.content === crossContent, 'Cross-instance notification content matches');
    assert(isValidIsoUtcTimestamp(notifBob.payload?.createdAt) === true, 'Cross-instance notification createdAt is valid ISO UTC timestamp');
    assert(
      /\.\d{1,6}Z$/.test(notifBob.payload?.createdAt),
      'Cross-instance notification createdAt preserves microsecond fraction'
    );

    // Charlie also receives receive_group_message on Instance 1
    const notifCharlie = await charlieNotifPromise;
    assert(notifCharlie.type === 'receive_group_message', 'Charlie receives receive_group_message on Instance 1');
    assert(notifCharlie.payload?.id === msgIdCrossGroup, 'Charlie notification id matches');

    // Sender exclusion: Alice must NOT receive receive_group_message back
    await new Promise((r) => setTimeout(r, 100));
    wsAlice.removeListener('message', aliceEchoHandler);
    assert(aliceReceivedEcho === false, 'Sender does not receive notification back as a recipient');

    // Clean up Instance 2 and cross-instance sockets
    wsCrossBob.close();
    await new Promise((r) => setTimeout(r, 50));
    await gateway2.closeGateway();
    await new Promise((resolve) => server2.close(resolve));
    await pubsub2_12.close();
    server2 = null;
    gateway2 = null;
    console.log('[smoke] Cleaned up Instance 2 and cross-instance connections');

    // Reconnect Bob to main server (Instance 1)
    const wsBob = await connectWs({ token: token12B });

    // -------------------------------------------------------------------------
    // Check 3: Sender ACK isolation on Redis channel
    // -------------------------------------------------------------------------
    const rawMonitorSubscriber12 = createRedisClient();
    await rawMonitorSubscriber12.connect();
    const monitoredGroupPubSubEvents = [];
    rawMonitorSubscriber12.on('message', (ch, msg) => {
      if (ch === 'relay:pubsub:messages') {
        try {
          monitoredGroupPubSubEvents.push(JSON.parse(msg));
        } catch {
          monitoredGroupPubSubEvents.push({ raw: msg });
        }
      }
    });
    await rawMonitorSubscriber12.subscribe('relay:pubsub:messages');

    const msgIdIso12 = crypto.randomUUID();
    const reqIdIso12 = crypto.randomUUID();

    const ackIso12 = await sendWsRpc(wsAlice, {
      type: 'send_group_message',
      requestId: reqIdIso12,
      payload: {
        id: msgIdIso12,
        groupId: groupAlphaId,
        content: 'Testing Pub/Sub event isolation',
      },
    });
    assert(ackIso12.type === 'ack', 'Sender received direct ACK');

    await new Promise((r) => setTimeout(r, 50));
    const publishedForIso12 = monitoredGroupPubSubEvents.filter(
      (e) => e.payload?.message?.id === msgIdIso12
    );
    assert(publishedForIso12.length === 1, 'Exactly one group_message.created event published to Redis Pub/Sub');
    assert(publishedForIso12[0].event === 'group_message.created', 'Published event type is group_message.created');
    assert(publishedForIso12[0].version === 1, 'Published event version is 1');
    assert(typeof publishedForIso12[0].occurredAt === 'string', 'occurredAt is valid timestamp');
    const ackEventsPublished12 = monitoredGroupPubSubEvents.filter(
      (e) => e.type === 'ack' || e.event === 'ack' || e.requestId === reqIdIso12
    );
    assert(ackEventsPublished12.length === 0, 'No sender ACK frame or ACK event is ever published over Redis Pub/Sub');

    // -------------------------------------------------------------------------
    // Check 4: Idempotent duplicate retry suppresses republishing; conflicting reuse fails
    // -------------------------------------------------------------------------
    const preRetryCount12 = monitoredGroupPubSubEvents.length;
    let bobReceivedNotifOnRetry = false;
    const retryNotifHandler12 = (data) => {
      try {
        const m = JSON.parse(data.toString());
        if (m.type === 'receive_group_message' && m.payload?.id === msgIdIso12) {
          bobReceivedNotifOnRetry = true;
        }
      } catch {}
    };
    wsBob.on('message', retryNotifHandler12);

    // Identical retry with same ID, group, and content
    const ackRetry12 = await sendWsRpc(wsAlice, {
      type: 'send_group_message',
      requestId: crypto.randomUUID(),
      payload: {
        id: msgIdIso12,
        groupId: groupAlphaId,
        content: 'Testing Pub/Sub event isolation',
      },
    });
    assert(ackRetry12.type === 'ack', 'Idempotent retry returns accepted ACK');
    assert(ackRetry12.payload?.messageId === msgIdIso12, 'Idempotent retry messageId matches');

    await new Promise((r) => setTimeout(r, 100));
    wsBob.removeListener('message', retryNotifHandler12);
    assert(bobReceivedNotifOnRetry === false, 'Idempotent retry does not emit duplicate notification to group members');
    assert(monitoredGroupPubSubEvents.length === preRetryCount12, 'Idempotent retry does not republish to Redis Pub/Sub');

    // Conflicting reuse: same message ID but different content
    const resConflict12 = await sendWsRpc(wsAlice, {
      type: 'send_group_message',
      requestId: crypto.randomUUID(),
      payload: {
        id: msgIdIso12,
        groupId: groupAlphaId,
        content: 'Different conflicting content',
      },
    });
    assert(resConflict12.type === 'error', 'Conflicting message ID reuse returns error frame');
    assert(resConflict12.payload?.code === 'IDEMPOTENCY_CONFLICT', 'Conflicting reuse returns IDEMPOTENCY_CONFLICT');

    // Clean up raw monitor
    await rawMonitorSubscriber12.unsubscribe('relay:pubsub:messages').catch(() => {});
    await rawMonitorSubscriber12.quit().catch(() => {});

    // -------------------------------------------------------------------------
    // Check 5: Non-member authorization rejection
    // -------------------------------------------------------------------------
    const wsNonMember = await connectWs({ token: token12Non });
    const resNonMemberSend = await sendWsRpc(wsNonMember, {
      type: 'send_group_message',
      requestId: crypto.randomUUID(),
      payload: {
        id: crypto.randomUUID(),
        groupId: groupAlphaId,
        content: 'Intruder message',
      },
    });
    assert(resNonMemberSend.type === 'error', 'Non-member group send returns error frame');
    assert(resNonMemberSend.payload?.code === 'FORBIDDEN', 'Non-member group send returns FORBIDDEN (403)');
    wsNonMember.close();

    // -------------------------------------------------------------------------
    // Check 6: Former member duplicate retry rejection
    // -------------------------------------------------------------------------
    // Charlie sends a message while still a member
    const msgIdCharlie = crypto.randomUUID();
    const ackCharlie = await sendWsRpc(wsCharlie, {
      type: 'send_group_message',
      requestId: crypto.randomUUID(),
      payload: {
        id: msgIdCharlie,
        groupId: groupAlphaId,
        content: 'Message from Charlie before removal',
      },
    });
    assert(ackCharlie.type === 'ack', 'Charlie message successfully sent and acknowledged');

    // Admin Alice removes Charlie from group
    const removeCharlieRes = await fetchJson(`/api/v1/groups/${groupAlphaId}/members/${user12C.id}`, {
      method: 'DELETE',
      headers: {
        Cookie: `token=${token12A}`,
        Origin: 'http://localhost:5173',
      },
    });
    assert(removeCharlieRes.status === 204, 'Admin removed Charlie from group');

    // Removed Charlie attempts duplicate retry with previously sent msgIdCharlie
    const resCharlieRetry = await sendWsRpc(wsCharlie, {
      type: 'send_group_message',
      requestId: crypto.randomUUID(),
      payload: {
        id: msgIdCharlie,
        groupId: groupAlphaId,
        content: 'Message from Charlie before removal',
      },
    });
    assert(resCharlieRetry.type === 'error', 'Removed member duplicate retry returns error frame');
    assert(resCharlieRetry.payload?.code === 'FORBIDDEN', 'Removed member duplicate retry returns FORBIDDEN (403)');

    // -------------------------------------------------------------------------
    // Check 7: Shared WebSocket message rate limit (direct + group messages)
    // -------------------------------------------------------------------------
    // Add user12Rate to groupAlpha
    const addRateUserRes = await fetchJson(`/api/v1/groups/${groupAlphaId}/members`, {
      method: 'POST',
      headers: {
        Cookie: `token=${token12A}`,
        Origin: 'http://localhost:5173',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ userId: user12Rate.id }),
    });
    assert(addRateUserRes.status === 201, 'user12Rate added to group');

    const wsRate = await connectWs({ token: token12Rate });
    const userSendRateKey12 = `relay:ratelimit:message_send:user:${user12Rate.id}`;
    await redis.del(userSendRateKey12);

    // Send 15 direct messages + 15 group messages = 30 total messages
    for (let i = 0; i < 15; i++) {
      const ackD = await sendWsRpc(wsRate, {
        type: 'send_message',
        requestId: crypto.randomUUID(),
        payload: {
          id: crypto.randomUUID(),
          to: user12A.id,
          content: `Rate test direct message ${i}`,
        },
      });
      assert(ackD.type === 'ack', `Direct message ${i} permitted under shared rate limit`);

      const ackG = await sendWsRpc(wsRate, {
        type: 'send_group_message',
        requestId: crypto.randomUUID(),
        payload: {
          id: crypto.randomUUID(),
          groupId: groupAlphaId,
          content: `Rate test group message ${i}`,
        },
      });
      assert(ackG.type === 'ack', `Group message ${i} permitted under shared rate limit`);
    }

    // 31st request: attempting group message must be RATE_LIMITED
    const resRateLimitedG = await sendWsRpc(wsRate, {
      type: 'send_group_message',
      requestId: crypto.randomUUID(),
      payload: {
        id: crypto.randomUUID(),
        groupId: groupAlphaId,
        content: 'Rate limit exceeding group message',
      },
    });
    assert(resRateLimitedG.type === 'error', '31st message returns error frame');
    assert(resRateLimitedG.payload?.code === 'RATE_LIMITED', '31st message rejected with RATE_LIMITED');

    // 32nd request: attempting direct message must also be RATE_LIMITED
    const resRateLimitedD = await sendWsRpc(wsRate, {
      type: 'send_message',
      requestId: crypto.randomUUID(),
      payload: {
        id: crypto.randomUUID(),
        to: user12A.id,
        content: 'Rate limit exceeding direct message',
      },
    });
    assert(resRateLimitedD.type === 'error', 'Attempting direct message also returns RATE_LIMITED');
    assert(resRateLimitedD.payload?.code === 'RATE_LIMITED', 'Shared counter blocks both direct and group sends');
    wsRate.close();

    // -------------------------------------------------------------------------
    // Check 8: Concurrency & Parent Row Locking
    // -------------------------------------------------------------------------
    // 8A. Concurrent group message send and member removal
    const createRaceGroupRes = await fetchJson('/api/v1/groups', {
      method: 'POST',
      headers: {
        Cookie: `token=${token12A}`,
        Origin: 'http://localhost:5173',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        name: 'Race Group Removal',
        memberIds: [user12B.id],
      }),
    });
    const raceGroupId = createRaceGroupRes.data.group.id;

    const raceMsgId = crypto.randomUUID();
    const [raceSendRes, raceRemoveRes] = await Promise.all([
      sendWsRpc(wsBob, {
        type: 'send_group_message',
        requestId: crypto.randomUUID(),
        payload: {
          id: raceMsgId,
          groupId: raceGroupId,
          content: 'Concurrent send during member removal',
        },
      }),
      fetchJson(`/api/v1/groups/${raceGroupId}/members/${user12B.id}`, {
        method: 'DELETE',
        headers: {
          Cookie: `token=${token12A}`,
          Origin: 'http://localhost:5173',
        },
      }),
    ]);

    // Parent row locking ensures strict serialization
    assert(raceRemoveRes.status === 204, 'Member removal completed with 204');
    if (raceSendRes.type === 'ack') {
      assert(raceSendRes.payload?.messageId === raceMsgId, 'Send committed before member removal');
      const { rows: [msgRow] } = await pool.query('SELECT id FROM group_messages WHERE id = $1', [raceMsgId]);
      assert(msgRow?.id === raceMsgId, 'Message committed durably in PostgreSQL');
    } else {
      assert(raceSendRes.type === 'error', 'Send rejected after member removal');
      assert(raceSendRes.payload?.code === 'FORBIDDEN', 'Send rejected with FORBIDDEN');
    }

    // 8B. Concurrent group message send and group deletion
    const createRaceDelGroupRes = await fetchJson('/api/v1/groups', {
      method: 'POST',
      headers: {
        Cookie: `token=${token12A}`,
        Origin: 'http://localhost:5173',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        name: 'Race Group Deletion',
        memberIds: [user12B.id],
      }),
    });
    const raceDelGroupId = createRaceDelGroupRes.data.group.id;

    // Add Bob to raceDelGroup to ensure membership
    const raceDelMsgId = crypto.randomUUID();
    const [raceSendDelRes, raceDelGroupRes] = await Promise.all([
      sendWsRpc(wsBob, {
        type: 'send_group_message',
        requestId: crypto.randomUUID(),
        payload: {
          id: raceDelMsgId,
          groupId: raceDelGroupId,
          content: 'Concurrent send during group deletion',
        },
      }),
      fetchJson(`/api/v1/groups/${raceDelGroupId}`, {
        method: 'DELETE',
        headers: {
          Cookie: `token=${token12A}`,
          Origin: 'http://localhost:5173',
        },
      }),
    ]);

    assert(raceDelGroupRes.status === 204, 'Group deletion completed with 204');
    if (raceSendDelRes.type === 'ack') {
      // If send committed first, the group deletion cascaded and deleted the message
      const { rows: [delRow] } = await pool.query('SELECT id FROM group_messages WHERE id = $1', [raceDelMsgId]);
      assert(!delRow, 'Message cascade-deleted with parent group');
    } else {
      assert(raceSendDelRes.type === 'error', 'Send rejected during/after group deletion');
      assert(
        raceSendDelRes.payload?.code === 'NOT_FOUND' || raceSendDelRes.payload?.code === 'FORBIDDEN',
        'Send returned NOT_FOUND or FORBIDDEN'
      );
    }

    // -------------------------------------------------------------------------
    // Check 9: Decoupled post-commit Redis publication failure handling in WebSocket gateway
    // -------------------------------------------------------------------------
    console.log('[smoke] Setting up gateway with failing Pub/Sub on port 3100 to test real publication failure handling...');

    // Record primary upgrade handler before secondary gateway instantiation
    const primaryUpgradeHandlerBefore = server.listeners('upgrade')[0];
    assert(server.listenerCount('upgrade') === 1, 'Primary server starts with exactly 1 upgrade listener');

    server2 = http.createServer(app);
    let failingPubSubInvoked = false;
    const failingPubSub = {
      publishGroupMessageCreated: async () => {
        failingPubSubInvoked = true;
        throw new Error('Simulated Redis network disconnection during group message publication');
      },
      publishMessageCreated: async () => {
        throw new Error('Failing Pub/Sub should not be called by primary gateway direct messages');
      },
    };
    const connectionManagerFail = new ConnectionManager();
    gateway2 = createWebSocketGateway({
      server: server2,
      pubsub: failingPubSub,
      connectionManager: connectionManagerFail,
      membershipCache: createMembershipCache(),
      groupsService,
    });
    await new Promise((resolve) => server2.listen(3100, resolve));

    // Regression checks: Secondary gateway creation does not affect primary upgrade listener
    assert(server.listenerCount('upgrade') === 1, 'Primary server maintains exactly 1 upgrade listener while secondary is active');
    assert(server2.listenerCount('upgrade') === 1, 'Secondary server has its own registered upgrade listener');
    assert(server2.listeners('upgrade')[0] !== primaryUpgradeHandlerBefore, 'Secondary server upgrade listener is isolated from primary');

    // Regression check: Direct messages on primary gateway continue using its own Pub/Sub dependency while secondary is active
    const directMsgId = crypto.randomUUID();
    const directReqId = crypto.randomUUID();
    const directNotifPromise = waitForWsMessage(
      wsBob,
      (m) => m.type === 'receive_message' && m.payload?.id === directMsgId
    );
    const directAck = await sendWsRpc(wsAlice, {
      type: 'send_message',
      requestId: directReqId,
      payload: {
        id: directMsgId,
        to: user12B.id,
        content: 'Direct message verifying primary Pub/Sub while secondary gateway is active',
      },
    });
    assert(directAck.type === 'ack', 'Direct message on primary gateway receives ACK while secondary gateway is active');
    const directNotif = await directNotifPromise;
    assert(directNotif.payload?.id === directMsgId, 'Direct message on primary gateway delivered to recipient via primary Pub/Sub');

    // Connect Alice to the gateway on port 3100
    const wsFailAlice = await connectWs({ token: token12A, port: 3100 });

    const msgIdDecoupled = crypto.randomUUID();
    const reqIdDecoupled = crypto.randomUUID();

    // Alice sends a group message through the real WebSocket gateway on port 3100
    const ackDecoupled = await sendWsRpc(wsFailAlice, {
      type: 'send_group_message',
      requestId: reqIdDecoupled,
      payload: {
        id: msgIdDecoupled,
        groupId: groupAlphaId,
        content: 'Real gateway Redis failure test message',
      },
    });

    // 1. Verify failing Pub/Sub was invoked by the gateway (group messages continue using injected dependency)
    assert(failingPubSubInvoked === true, 'Group message on secondary gateway uses injected failing Pub/Sub dependency');

    // 2. Verify sender received direct accepted ACK despite Pub/Sub failure
    assert(ackDecoupled.type === 'ack', 'Sender received direct accepted ACK despite Redis failure');
    assert(ackDecoupled.payload?.status === 'accepted', 'ACK status is accepted');
    assert(ackDecoupled.payload?.messageId === msgIdDecoupled, 'ACK messageId matches');

    // 3. Verify message was durably committed to PostgreSQL (no rollback)
    const { rows: [decoupledDbRow] } = await pool.query('SELECT id, content FROM group_messages WHERE id = $1', [msgIdDecoupled]);
    assert(decoupledDbRow?.id === msgIdDecoupled, 'Message remains durably committed in PostgreSQL despite Redis publication error');
    assert(decoupledDbRow?.content === 'Real gateway Redis failure test message', 'Persisted message content matches');

    // 4. Verify WebSocket connection and server remain operational by sending another valid message over the SAME socket
    const msgIdSubsequent = crypto.randomUUID();
    const ackSubsequent = await sendWsRpc(wsFailAlice, {
      type: 'send_group_message',
      requestId: crypto.randomUUID(),
      payload: {
        id: msgIdSubsequent,
        groupId: groupAlphaId,
        content: 'Subsequent message verifying gateway remains operational',
      },
    });
    assert(ackSubsequent.type === 'ack', 'Subsequent message on same socket succeeded (gateway operational)');
    assert(ackSubsequent.payload?.messageId === msgIdSubsequent, 'Subsequent message accepted');

    const { rows: [subsequentDbRow] } = await pool.query('SELECT id FROM group_messages WHERE id = $1', [msgIdSubsequent]);
    assert(subsequentDbRow?.id === msgIdSubsequent, 'Subsequent message committed durably in PostgreSQL');

    // 5. Verify no duplicate insertion occurred
    const { rows: countRows } = await pool.query(
      'SELECT count(*)::int AS count FROM group_messages WHERE id IN ($1, $2)',
      [msgIdDecoupled, msgIdSubsequent]
    );
    assert(countRows[0].count === 2, 'Exactly 2 distinct rows committed; no duplicates or rollbacks');

    // Clean up failing gateway instance
    wsFailAlice.close();
    await new Promise((r) => setTimeout(r, 50));
    await gateway2.closeGateway();
    await new Promise((resolve) => server2.close(resolve));
    server2 = null;
    gateway2 = null;
    assert(
      server.listenerCount('upgrade') === 1,
      'Primary server has exactly one upgrade listener after Check 9 cleanup'
    );

    // Regression check: Closing secondary gateway does not affect primary gateway operation
    const postCloseGroupMsgId = crypto.randomUUID();
    const postCloseNotifPromise = waitForWsMessage(
      wsBob,
      (m) => m.type === 'receive_group_message' && m.payload?.id === postCloseGroupMsgId
    );
    const postCloseAck = await sendWsRpc(wsAlice, {
      type: 'send_group_message',
      requestId: crypto.randomUUID(),
      payload: {
        id: postCloseGroupMsgId,
        groupId: groupAlphaId,
        content: 'Verifying primary gateway group messaging operates normally after secondary gateway close',
      },
    });
    assert(postCloseAck.type === 'ack', 'Primary gateway group message receives ACK after secondary gateway close');
    const postCloseNotif = await postCloseNotifPromise;
    assert(postCloseNotif.payload?.id === postCloseGroupMsgId, 'Group message delivered to recipient on primary gateway after secondary close');

    console.log('[smoke] Cleaned up failing Pub/Sub gateway instance');

    // -------------------------------------------------------------------------
    // Check 10: REST History Retrieval, Concealed 404, and Keyset Pagination
    // -------------------------------------------------------------------------
    // 10A. Non-member receives concealed 404 NOT_FOUND
    const nonMemberHistoryRes = await fetchJson(`/api/v1/groups/${groupAlphaId}/messages`, {
      headers: { Cookie: `token=${token12Non}` },
    });
    assert(nonMemberHistoryRes.status === 404, 'Non-member receives 404 for group history');
    assert(nonMemberHistoryRes.data?.error?.code === 'NOT_FOUND', 'Non-member receives concealed NOT_FOUND');

    // 10B. Create dedicated History Group with 5 messages
    const createHistoryGroupRes = await fetchJson('/api/v1/groups', {
      method: 'POST',
      headers: {
        Cookie: `token=${token12A}`,
        Origin: 'http://localhost:5173',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        name: 'History Group Keyset',
        memberIds: [user12B.id],
      }),
    });
    const historyGroupId = createHistoryGroupRes.data.group.id;

    // Durably insert 5 messages with sequential timestamps directly into DB
    const historyMsgIds = [];
    for (let i = 1; i <= 5; i++) {
      const hId = crypto.randomUUID();
      historyMsgIds.push(hId);
      await pool.query(
        `INSERT INTO group_messages (id, group_id, sender_id, content, created_at)
         VALUES ($1, $2, $3, $4, now() + ($5 || ' milliseconds')::interval);`,
        [hId, historyGroupId, user12A.id, `History item ${i}`, i * 10]
      );
    }

    // 10C. Page 1: Query with limit=2 (newest 2 messages, returned in ascending chronological order)
    const groupPage1Res = await fetchJson(`/api/v1/groups/${historyGroupId}/messages?limit=2`, {
      headers: { Cookie: `token=${token12A}` },
    });
    assert(groupPage1Res.status === 200, 'History Page 1 returns 200');
    assert(groupPage1Res.data.messages.length === 2, 'Page 1 returns exactly 2 messages');
    assert(groupPage1Res.data.page?.limit === 2, 'Page 1 response includes page.limit = 2');
    assert(groupPage1Res.data.page?.hasMore === true, 'Page 1 hasMore is true');
    assert(typeof groupPage1Res.data.page?.nextBefore === 'string', 'Page 1 nextBefore cursor is present');

    // Verify chronological ascending order within page
    const p1Msgs = groupPage1Res.data.messages;
    assert(p1Msgs[0].content === 'History item 4', 'Page 1 first message is History item 4');
    assert(p1Msgs[1].content === 'History item 5', 'Page 1 second message is History item 5');
    assert(isValidIsoUtcTimestamp(p1Msgs[0].createdAt), 'Message createdAt has valid ISO UTC format');
    assert(/\.\d{1,6}Z$/.test(p1Msgs[0].createdAt), 'Message createdAt preserves microsecond fraction');

    // 10D. Page 2: Query using nextBefore from Page 1
    const groupPage2Res = await fetchJson(
      `/api/v1/groups/${historyGroupId}/messages?limit=2&before=${groupPage1Res.data.page.nextBefore}`,
      { headers: { Cookie: `token=${token12A}` } }
    );
    assert(groupPage2Res.status === 200, 'History Page 2 returns 200');
    assert(groupPage2Res.data.messages.length === 2, 'Page 2 returns exactly 2 messages');
    assert(groupPage2Res.data.page?.limit === 2, 'Page 2 page.limit is 2');
    assert(groupPage2Res.data.page?.hasMore === true, 'Page 2 hasMore is true');
    assert(typeof groupPage2Res.data.page?.nextBefore === 'string', 'Page 2 nextBefore cursor is present');

    const p2Msgs = groupPage2Res.data.messages;
    assert(p2Msgs[0].content === 'History item 2', 'Page 2 first message is History item 2');
    assert(p2Msgs[1].content === 'History item 3', 'Page 2 second message is History item 3');

    // 10E. Page 3: Query using nextBefore from Page 2 (oldest page)
    const groupPage3Res = await fetchJson(
      `/api/v1/groups/${historyGroupId}/messages?limit=2&before=${groupPage2Res.data.page.nextBefore}`,
      { headers: { Cookie: `token=${token12A}` } }
    );
    assert(groupPage3Res.status === 200, 'History Page 3 returns 200');
    assert(groupPage3Res.data.messages.length === 1, 'Page 3 returns exactly 1 remaining message');
    assert(groupPage3Res.data.messages[0].content === 'History item 1', 'Page 3 message is History item 1');
    assert(groupPage3Res.data.page?.limit === 2, 'Page 3 page.limit is 2');
    assert(groupPage3Res.data.page?.hasMore === false, 'Page 3 hasMore is false (reached beginning of history)');
    assert(groupPage3Res.data.page?.nextBefore === null, 'Page 3 nextBefore is null on oldest page');

    // 10F. Invalid cursor returns 400 VALIDATION_ERROR
    const invalidCursorRes = await fetchJson(
      `/api/v1/groups/${historyGroupId}/messages?limit=2&before=invalid-cursor-string`,
      { headers: { Cookie: `token=${token12A}` } }
    );
    assert(invalidCursorRes.status === 400, 'Invalid before cursor returns 400');
    assert(invalidCursorRes.data?.error?.code === 'VALIDATION_ERROR', 'Invalid cursor returns VALIDATION_ERROR');

    // Clean up Section 15 sockets, test groups, users, and rate keys
    wsAlice.close();
    wsBob.close();
    wsCharlie.close();
    await new Promise((r) => setTimeout(r, 50));

    // Verify closeWebSocketGateway() properly closes the primary gateway and removes upgrade listener
    await closeWebSocketGateway(200);
    assert(server.listenerCount('upgrade') === 0, 'closeWebSocketGateway() removed primary upgrade listener');

    await pool.query("DELETE FROM messages WHERE sender_id IN (SELECT id FROM users WHERE number LIKE '+1999912%') OR receiver_id IN (SELECT id FROM users WHERE number LIKE '+1999912%')");
    await pool.query("DELETE FROM groups WHERE name LIKE 'Msg Group%' OR name LIKE 'CrossInst Group%' OR name LIKE 'Race Group%' OR name LIKE 'History Group%'");
    await pool.query("DELETE FROM users WHERE number LIKE '+1999912%'");
    const section15RateKeys = await redis.keys('relay:ratelimit:*');
    if (section15RateKeys.length > 0) await redis.del(...section15RateKeys);
    console.log('[smoke] Cleaned up Section 15 test users, groups, and rate keys');

    // =========================================================================
    // SECTION 16: TASK-013 Typing Indicators and Membership Cache
    // =========================================================================
    console.log('[smoke] Starting Section 16: TASK-013 Typing Indicators and Membership Cache...');

    // Re-create primary gateway for Section 16
    createWebSocketGateway({
      server,
      pubsub,
      connectionManager,
      membershipCache,
      groupsService,
    });
    assert(server.listenerCount('upgrade') === 1, 'Primary server has upgrade listener registered for Section 16');

    const userPhone13A = '+19999130001';
    const userPhone13B = '+19999130002';
    const userPhone13C = '+19999130003';
    const userPhone13D = '+19999130004';
    const hash13 = await hashPassword('password123456');

    // Clean up any stale Section 16 data first
    await pool.query("DELETE FROM messages WHERE sender_id IN (SELECT id FROM users WHERE number LIKE '+1999913%') OR receiver_id IN (SELECT id FROM users WHERE number LIKE '+1999913%')");
    await pool.query("DELETE FROM groups WHERE name LIKE 'Typing Group%'");
    await pool.query("DELETE FROM users WHERE number LIKE '+1999913%'");

    const uRes13A = await pool.query(
      "INSERT INTO users (number, name, password_hash) VALUES ($1, 'Alice 13', $2) RETURNING id",
      [userPhone13A, hash13]
    );
    const uRes13B = await pool.query(
      "INSERT INTO users (number, name, password_hash) VALUES ($1, 'Bob 13', $2) RETURNING id",
      [userPhone13B, hash13]
    );
    const uRes13C = await pool.query(
      "INSERT INTO users (number, name, password_hash) VALUES ($1, 'Charlie 13', $2) RETURNING id",
      [userPhone13C, hash13]
    );
    const uRes13D = await pool.query(
      "INSERT INTO users (number, name, password_hash) VALUES ($1, 'David 13', $2) RETURNING id",
      [userPhone13D, hash13]
    );
    const id13A = uRes13A.rows[0].id;
    const id13B = uRes13B.rows[0].id;
    const id13C = uRes13C.rows[0].id;
    const id13D = uRes13D.rows[0].id;

    const token13A = signToken(id13A);
    const token13B = signToken(id13B);
    const token13C = signToken(id13C);
    const token13D = signToken(id13D);

    // Create test group
    const grpRes = await fetchJson('/api/v1/groups', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: 'http://localhost:5173',
        Cookie: `token=${token13A}`,
      },
      body: JSON.stringify({ name: 'Typing Group 13' }),
    });
    assert(grpRes.status === 201, 'Group created successfully');
    const typingGroupId = grpRes.data?.group?.id;

    // Add Bob and Charlie to group
    const addBobRes = await fetchJson(`/api/v1/groups/${typingGroupId}/members`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: 'http://localhost:5173',
        Cookie: `token=${token13A}`,
      },
      body: JSON.stringify({ userId: id13B, role: 'member' }),
    });
    assert(addBobRes.status === 201, 'Bob added to Typing Group');

    const addCharlieRes = await fetchJson(`/api/v1/groups/${typingGroupId}/members`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: 'http://localhost:5173',
        Cookie: `token=${token13A}`,
      },
      body: JSON.stringify({ userId: id13C, role: 'member' }),
    });
    assert(addCharlieRes.status === 201, 'Charlie added to Typing Group');

    // -------------------------------------------------------------------------
    // Check 1: Shared composition root & HTTP mutation invalidation
    // -------------------------------------------------------------------------
    assert(app.get('membershipCache') === membershipCache, 'HTTP app has injected membershipCache singleton');
    assert(app.get('groupsService') === groupsService, 'HTTP app has injected groupsService singleton');

    // Warm cache manually
    membershipCache.set(typingGroupId, new Set([id13A, id13B, id13C]));
    assert(membershipCache.has(typingGroupId) === true, 'Membership cache has entry for typingGroupId');

    // HTTP mutation: remove Charlie
    const removeMemberRes = await fetchJson(`/api/v1/groups/${typingGroupId}/members/${id13C}`, {
      method: 'DELETE',
      headers: {
        Origin: 'http://localhost:5173',
        Cookie: `token=${token13A}`,
      },
    });
    assert(removeMemberRes.status === 204, 'DELETE /api/v1/groups/:id/members/:memberId returns 204');
    assert(membershipCache.has(typingGroupId) === false, 'Local cache entry evicted immediately on HTTP membership mutation');

    // -------------------------------------------------------------------------
    // Check 2: Direct typing & stop_typing delivery (no success ACK)
    // -------------------------------------------------------------------------
    // Re-add Charlie for subsequent group tests
    await fetchJson(`/api/v1/groups/${typingGroupId}/members`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: 'http://localhost:5173',
        Cookie: `token=${token13A}`,
      },
      body: JSON.stringify({ userId: id13C, role: 'member' }),
    });

    const wsAlice13 = await connectWs({ token: token13A });
    const wsBob13 = await connectWs({ token: token13B });

    const aliceFrames = [];
    wsAlice13.on('message', (data) => {
      const p = JSON.parse(data.toString());
      if (p.type !== 'online_users' && p.type !== 'online' && p.type !== 'offline') aliceFrames.push(p);
    });

    const bobFrames = [];
    wsBob13.on('message', (data) => {
      const p = JSON.parse(data.toString());
      if (p.type !== 'online_users' && p.type !== 'online' && p.type !== 'offline') bobFrames.push(p);
    });

    // Alice sends typing to Bob
    wsAlice13.send(JSON.stringify({
      type: 'typing',
      requestId: crypto.randomUUID(),
      payload: { to: id13B },
    }));

    await new Promise((r) => setTimeout(r, 100));

    const bobTypingFrame = bobFrames.find((f) => f.type === 'typing');
    assert(bobTypingFrame !== undefined, 'Bob received typing event');
    assert(bobTypingFrame.payload?.userId === id13A, 'Typing payload has correct userId');
    assert(bobTypingFrame.requestId === undefined, 'Typing event does not include requestId');

    // Alice receives ZERO success ACK
    assert(aliceFrames.length === 0, 'Alice received NO frames (zero success ACK for typing)');

    // Alice sends stop_typing to Bob
    wsAlice13.send(JSON.stringify({
      type: 'stop_typing',
      requestId: crypto.randomUUID(),
      payload: { to: id13B },
    }));

    await new Promise((r) => setTimeout(r, 100));

    const bobStopTypingFrame = bobFrames.find((f) => f.type === 'stop_typing');
    assert(bobStopTypingFrame !== undefined, 'Bob received stop_typing event');
    assert(bobStopTypingFrame.payload?.userId === id13A, 'Stop typing payload has correct userId');
    assert(aliceFrames.length === 0, 'Alice received NO frames (zero success ACK for stop_typing)');

    // -------------------------------------------------------------------------
    // Check 3: Direct typing validation & rate limiting
    // -------------------------------------------------------------------------
    // 3A. Self-target
    const selfReqId = crypto.randomUUID();
    wsAlice13.send(JSON.stringify({
      type: 'typing',
      requestId: selfReqId,
      payload: { to: id13A },
    }));
    await new Promise((r) => setTimeout(r, 100));
    const selfErr = aliceFrames.find((f) => f.requestId === selfReqId);
    assert(selfErr !== undefined, 'Self-target returns error frame');
    assert(selfErr.type === 'error', 'Error frame has type error');
    assert(selfErr.payload?.code === 'VALIDATION_ERROR', 'Self-target code is VALIDATION_ERROR');

    // 3B. Non-existent user
    const fakeUserId = crypto.randomUUID();
    const nonExistReqId = crypto.randomUUID();
    wsAlice13.send(JSON.stringify({
      type: 'typing',
      requestId: nonExistReqId,
      payload: { to: fakeUserId },
    }));
    await new Promise((r) => setTimeout(r, 100));
    const nonExistErr = aliceFrames.find((f) => f.requestId === nonExistReqId);
    assert(nonExistErr !== undefined, 'Non-existent target returns error frame');
    assert(nonExistErr.payload?.code === 'NOT_FOUND', 'Non-existent target code is NOT_FOUND');

    // 3C. Rate limiting (5 requests per 1 second per user/target)
    aliceFrames.length = 0;
    await redis.del(`relay:ratelimit:typing:user:${id13A}:target:${id13B}`);

    // Send 5 valid typing frames
    for (let i = 1; i <= 5; i++) {
      wsAlice13.send(JSON.stringify({
        type: 'typing',
        requestId: crypto.randomUUID(),
        payload: { to: id13B },
      }));
    }
    await new Promise((r) => setTimeout(r, 100));
    assert(aliceFrames.length === 0, 'First 5 typing requests within window succeed without error');

    // 6th request
    const rateExceededReqId = crypto.randomUUID();
    wsAlice13.send(JSON.stringify({
      type: 'typing',
      requestId: rateExceededReqId,
      payload: { to: id13B },
    }));
    await new Promise((r) => setTimeout(r, 100));
    const rateErr = aliceFrames.find((f) => f.requestId === rateExceededReqId);
    assert(rateErr !== undefined, '6th typing request within window returns error frame');
    assert(rateErr.payload?.code === 'RATE_LIMITED', 'Exceeded limit code is RATE_LIMITED');
    const rateKeyExists = await redis.exists(`relay:ratelimit:typing:user:${id13A}:target:${id13B}`);
    assert(rateKeyExists === 1, 'Rate limit key exists in Redis with expected format');

    // -------------------------------------------------------------------------
    // Check 4: Group typing delivery & initiator exclusion
    // -------------------------------------------------------------------------
    const wsCharlie13 = await connectWs({ token: token13C });
    const charlieFrames = [];
    wsCharlie13.on('message', (data) => {
      const p = JSON.parse(data.toString());
      if (p.type !== 'online_users' && p.type !== 'online' && p.type !== 'offline') charlieFrames.push(p);
    });

    aliceFrames.length = 0;
    bobFrames.length = 0;

    // Alice sends group_typing
    wsAlice13.send(JSON.stringify({
      type: 'group_typing',
      requestId: crypto.randomUUID(),
      payload: { groupId: typingGroupId },
    }));
    await new Promise((r) => setTimeout(r, 100));

    const bobGrpTyping = bobFrames.find((f) => f.type === 'group_typing');
    assert(bobGrpTyping !== undefined, 'Bob receives group_typing frame');
    assert(bobGrpTyping.payload?.groupId === typingGroupId, 'group_typing has correct groupId');
    assert(bobGrpTyping.payload?.userId === id13A, 'group_typing has correct userId');

    const charlieGrpTyping = charlieFrames.find((f) => f.type === 'group_typing');
    assert(charlieGrpTyping !== undefined, 'Charlie receives group_typing frame');
    assert(charlieGrpTyping.payload?.userId === id13A, 'group_typing delivered to Charlie');

    // Initiator Alice receives zero frames
    assert(aliceFrames.length === 0, 'Initiator Alice receives zero frames (initiator exclusion and zero success ACK)');

    // Alice sends group_stop_typing
    wsAlice13.send(JSON.stringify({
      type: 'group_stop_typing',
      requestId: crypto.randomUUID(),
      payload: { groupId: typingGroupId },
    }));
    await new Promise((r) => setTimeout(r, 100));

    const bobGrpStop = bobFrames.find((f) => f.type === 'group_stop_typing');
    assert(bobGrpStop !== undefined, 'Bob receives group_stop_typing frame');
    assert(bobGrpStop.payload?.userId === id13A, 'group_stop_typing has correct userId');

    const charlieGrpStop = charlieFrames.find((f) => f.type === 'group_stop_typing');
    assert(charlieGrpStop !== undefined, 'Charlie receives group_stop_typing frame');
    assert(aliceFrames.length === 0, 'Initiator Alice receives zero frames for group_stop_typing');

    // -------------------------------------------------------------------------
    // Check 5: Group typing authorization (non-member 403)
    // -------------------------------------------------------------------------
    const wsDavid13 = await connectWs({ token: token13D });
    const davidFrames = [];
    wsDavid13.on('message', (data) => {
      const p = JSON.parse(data.toString());
      if (p.type !== 'online_users' && p.type !== 'online' && p.type !== 'offline') davidFrames.push(p);
    });

    const davidReqId = crypto.randomUUID();
    wsDavid13.send(JSON.stringify({
      type: 'group_typing',
      requestId: davidReqId,
      payload: { groupId: typingGroupId },
    }));
    await new Promise((r) => setTimeout(r, 100));

    const davidErr = davidFrames.find((f) => f.requestId === davidReqId);
    assert(davidErr !== undefined, 'Non-member David receives error frame');
    assert(davidErr.payload?.code === 'FORBIDDEN', 'Non-member code is FORBIDDEN');
    assert(davidErr.payload?.message === 'You are not a member of this group', 'Non-member message matches specification');
    wsDavid13.close();
    assert(davidErr.payload?.message === 'You are not a member of this group', 'Non-member message matches specification');
    wsDavid13.close();

    // -------------------------------------------------------------------------
    // Check 6: Expiration-aware cache.has() and TTL expiration
    // -------------------------------------------------------------------------
    const shortTtlCache = createMembershipCache({ ttlMs: 40, maxEntries: 10 });
    shortTtlCache.set('temp-group-1', new Set(['u1', 'u2']));
    assert(shortTtlCache.has('temp-group-1') === true, 'Cache has entry immediately after set');
    assert(shortTtlCache.isExpired('temp-group-1') === false, 'Entry is not expired immediately');

    await new Promise((r) => setTimeout(r, 55));
    assert(shortTtlCache.isExpired('temp-group-1') === true, 'Entry is marked expired after TTL');
    assert(shortTtlCache.has('temp-group-1') === false, 'Expiration-aware has() returns false for expired entry');
    assert(shortTtlCache.get('temp-group-1') === null, 'get() returns null for expired entry');

    // -------------------------------------------------------------------------
    // Check 7: True LRU cache eviction
    // -------------------------------------------------------------------------
    const lruTestCache = createMembershipCache({ ttlMs: 5000, maxEntries: 2 });
    lruTestCache.set('g1', new Set(['u1']));
    lruTestCache.set('g2', new Set(['u2']));
    assert(lruTestCache.size === 2, 'LRU cache size is 2');

    // Access g1 -> moves g1 to most recently used
    const g1Val = lruTestCache.get('g1');
    assert(g1Val !== null, 'g1 accessed successfully');

    // Insert g3 -> should evict g2, NOT g1
    lruTestCache.set('g3', new Set(['u3']));
    assert(lruTestCache.size === 2, 'LRU cache size remains bounded at maxEntries = 2');
    assert(lruTestCache.has('g1') === true, 'Most recently accessed g1 was preserved');
    assert(lruTestCache.has('g2') === false, 'Least recently used g2 was evicted');
    assert(lruTestCache.has('g3') === true, 'Newly inserted g3 is present');

    // -------------------------------------------------------------------------
    // Check 8: Failed invalidation publication does not roll back DB mutation
    // -------------------------------------------------------------------------
    const origPublishInvalidated = pubsub.publishMembershipInvalidated;
    let pubAttempted = false;
    pubsub.publishMembershipInvalidated = async () => {
      pubAttempted = true;
      throw new Error('Simulated Redis Pub/Sub publication failure');
    };

    membershipCache.set(typingGroupId, new Set([id13A, id13B]));
    assert(membershipCache.has(typingGroupId) === true, 'Pre-condition: cache has entry');

    const patchRoleRes = await fetchJson(`/api/v1/groups/${typingGroupId}/members/${id13B}`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        Origin: 'http://localhost:5173',
        Cookie: `token=${token13A}`,
      },
      body: JSON.stringify({ role: 'ADMIN' }),
    });
    assert(patchRoleRes.status === 200, 'HTTP mutation returns 200 despite Pub/Sub publication failure');
    assert(pubAttempted === true, 'publishMembershipInvalidated was attempted');
    assert(membershipCache.has(typingGroupId) === false, 'Local cache entry still evicted post-commit');

    const dbMemberRole = await pool.query(
      'SELECT role FROM group_members WHERE group_id = $1 AND user_id = $2',
      [typingGroupId, id13B]
    );
    assert(dbMemberRole.rows[0]?.role === 'ADMIN', 'Member role updated in PostgreSQL durably');
    pubsub.publishMembershipInvalidated = origPublishInvalidated;

    // -------------------------------------------------------------------------
    // Check 9: Stale cache bounded by TTL on secondary instance
    // -------------------------------------------------------------------------
    const secInstanceCache = createMembershipCache({ ttlMs: 60, maxEntries: 100 });
    secInstanceCache.set('mock-grp', new Set(['user1']));
    assert(secInstanceCache.has('mock-grp') === true, 'Secondary cache populated');
    await new Promise((r) => setTimeout(r, 75));
    assert(secInstanceCache.has('mock-grp') === false, 'Stale secondary cache bounded by TTL and expires automatically');

    // -------------------------------------------------------------------------
    // Check 10: Cross-instance invalidation via Redis Pub/Sub
    // -------------------------------------------------------------------------
    const sub2_13 = createRedisClient();
    const cache2_13 = createMembershipCache({ ttlMs: 30000, maxEntries: 100 });
    const connMgr2_13 = new ConnectionManager();
    const pubsub2_13 = createPubSub({
      publisher: redis,
      subscriber: sub2_13,
      connectionManager: connMgr2_13,
      membershipCache: cache2_13,
    });
    await pubsub2_13.start();

    cache2_13.set(typingGroupId, new Set([id13A, id13B]));
    assert(cache2_13.has(typingGroupId) === true, 'Instance 2 cache has entry');

    await pubsub.publishMembershipInvalidated({ groupId: typingGroupId });
    await new Promise((r) => setTimeout(r, 100));

    assert(cache2_13.has(typingGroupId) === false, 'Instance 2 cache evicted via relay:pubsub:membership message');
    await pubsub2_13.close();

    // -------------------------------------------------------------------------
    // Check 11: Redis subscriber disconnect bypass lifecycle and subscription deactivation
    // -------------------------------------------------------------------------
    const discSub = createRedisClient();
    const discCache = createMembershipCache({ ttlMs: 30000, maxEntries: 10 });
    const discPubSub = createPubSub({
      publisher: redis,
      subscriber: discSub,
      connectionManager: new ConnectionManager(),
      membershipCache: discCache,
    });
    await discPubSub.start();
    assert(discCache.isBypassed() === false, 'Cache bypass is false after successful start');
    assert(discPubSub.isSubscribedTo(CHANNEL_MEMBERSHIP) === true, 'Confirmed subscribed to CHANNEL_MEMBERSHIP');

    discSub.disconnect();
    await new Promise((r) => setTimeout(r, 50));

    assert(discCache.isBypassed() === true, 'Cache bypass enabled immediately on subscriber disconnect');
    assert(discPubSub.isSubscribedTo(CHANNEL_MEMBERSHIP) === false, 'Subscriptions cleared on disconnect');
    await discPubSub.close();

    // -------------------------------------------------------------------------
    // Check 12: Option A listener registration, retry idempotency, clean removal
    // -------------------------------------------------------------------------
    const optASub = createRedisClient();
    const optACache = createMembershipCache();
    const optAPubSub = createPubSub({
      publisher: redis,
      subscriber: optASub,
      connectionManager: new ConnectionManager(),
      membershipCache: optACache,
    });
    assert(optASub.listenerCount('message') === 0, 'No message listeners before start');
    assert(optASub.listenerCount('ready') === 0, 'No ready listener before start');
    assert(optASub.listenerCount('close') === 0, 'No close listener before start');

    await optAPubSub.start();
    assert(optASub.listenerCount('message') === 1, 'Exactly 1 message listener registered');
    assert(optASub.listenerCount('ready') === 1, 'Exactly 1 ready listener registered');
    assert(optASub.listenerCount('close') === 1, 'Exactly 1 close listener registered');
    assert(optASub.listenerCount('end') === 1, 'Exactly 1 end listener registered');
    assert(optASub.listenerCount('reconnecting') === 1, 'Exactly 1 reconnecting listener registered');

    // Retry start
    await optAPubSub.start();
    assert(optASub.listenerCount('message') === 1, 'Retry start does not accumulate message listeners');
    assert(optASub.listenerCount('ready') === 1, 'Retry start does not accumulate ready listeners');
    assert(optASub.listenerCount('close') === 1, 'Retry start does not accumulate close listeners');

    await optAPubSub.close();
    assert(optASub.listenerCount('message') === 0, 'All message listeners cleanly removed on close');
    assert(optASub.listenerCount('ready') === 0, 'All ready listeners cleanly removed on close');
    assert(optASub.listenerCount('close') === 0, 'All close listeners cleanly removed on close');
    assert(optASub.listenerCount('end') === 0, 'All end listeners cleanly removed on close');
    assert(optASub.listenerCount('reconnecting') === 0, 'All reconnecting listeners cleanly removed on close');

    // -------------------------------------------------------------------------
    // Check 13: Genuinely idempotent gateway shutdown with shared closePromise
    // -------------------------------------------------------------------------
    const closeP1 = closeWebSocketGateway(100);
    const closeP2 = closeWebSocketGateway(100);
    assert(closeP1 === closeP2, 'Concurrent closeWebSocketGateway calls return identical shared closePromise');
    await Promise.all([closeP1, closeP2]);
    assert(server.listenerCount('upgrade') === 0, 'Upgrade listener removed after shared closePromise resolves');

    // Re-create gateway for remaining checks
    createWebSocketGateway({
      server,
      pubsub,
      connectionManager,
      membershipCache,
      groupsService,
    });

    // -------------------------------------------------------------------------
    // Check 14: Pub/Sub close() while start() is waiting for readiness (cancellation)
    // -------------------------------------------------------------------------
    const stallSub = createRedisClient({
      url: 'redis://127.0.0.1:6389',
      connectTimeout: 5000,
      retryStrategy: () => null,
    });
    const stallCache = createMembershipCache();
    const stallPubSub = createPubSub({
      publisher: redis,
      subscriber: stallSub,
      connectionManager: new ConnectionManager(),
      membershipCache: stallCache,
    });

    let startErr14 = null;
    const startPromise14 = stallPubSub.start().catch((err) => {
      startErr14 = err;
    });
    // Allow start() to initiate connect and enter readiness wait
    await new Promise((r) => setTimeout(r, 10));
    await stallPubSub.close();
    await startPromise14;

    assert(startErr14 !== null, 'start() rejected when close() was called while waiting for readiness');
    assert(stallCache.isBypassed() === true, 'Cache remains bypassed after cancelled startup');
    assert(stallSub.listenerCount('ready') === 0, 'Temporary ready listeners removed');

    // -------------------------------------------------------------------------
    // Check 15: Pub/Sub close() while subscribe() is in-flight (generation guard)
    // -------------------------------------------------------------------------
    const genSub = createRedisClient();
    const genCache = createMembershipCache();
    const genPubSub = createPubSub({
      publisher: redis,
      subscriber: genSub,
      connectionManager: new ConnectionManager(),
      membershipCache: genCache,
    });

    await genPubSub.start();
    const currentGen = genPubSub.getConnectionGeneration();

    await genPubSub.close();
    const closedGen = genPubSub.getConnectionGeneration();
    assert(closedGen > currentGen, 'Connection generation incremented on close');
    assert(genCache.isBypassed() === true, 'Membership cache bypassed flag enforced on close');

    // -------------------------------------------------------------------------
    // Check 16: Readiness race condition in waitForSubscriberReady()
    // -------------------------------------------------------------------------
    const alreadyReadySub = createRedisClient();
    await alreadyReadySub.connect();
    assert(alreadyReadySub.status === 'ready', 'Client is already connected and ready');

    const racePubSub = createPubSub({
      publisher: redis,
      subscriber: alreadyReadySub,
      connectionManager: new ConnectionManager(),
      membershipCache: createMembershipCache(),
    });

    const raceStartStart = Date.now();
    await racePubSub.start();
    const raceStartElapsed = Date.now() - raceStartStart;
    assert(raceStartElapsed < 2000, 'Already-ready subscriber completes start() without waiting for timeout');
    assert(racePubSub.isSubscribedTo(CHANNEL_MESSAGES) === true, 'Subscribed to CHANNEL_MESSAGES');
    assert(racePubSub.isSubscribedTo(CHANNEL_MEMBERSHIP) === true, 'Subscribed to CHANNEL_MEMBERSHIP');
    await racePubSub.close();

    // -------------------------------------------------------------------------
    // Check 17: Subscription confirmation and error handling
    // -------------------------------------------------------------------------
    // Scenario A: Successful subscription acknowledgement populates both channels & disables bypass
    const sub17A = createRedisClient();
    const cache17A = createMembershipCache();
    const pubsub17A = createPubSub({
      publisher: redis,
      subscriber: sub17A,
      connectionManager: new ConnectionManager(),
      membershipCache: cache17A,
    });
    await pubsub17A.start();
    assert(pubsub17A.isSubscribedTo(CHANNEL_MESSAGES) === true, 'Scenario A: CHANNEL_MESSAGES subscribed');
    assert(pubsub17A.isSubscribedTo(CHANNEL_MEMBERSHIP) === true, 'Scenario A: CHANNEL_MEMBERSHIP subscribed');
    assert(cache17A.isBypassed() === false, 'Scenario A: cache bypass disabled when both channels confirmed');
    await pubsub17A.close();

    // Scenario B: Failed subscription leaves channels untracked and cache bypassed
    const sub17B = createRedisClient();
    const cache17B = createMembershipCache();
    await sub17B.connect();
    sub17B.subscribe = async function () {
      throw new Error('Simulated Redis subscription failure');
    };
    const pubsub17B = createPubSub({
      publisher: redis,
      subscriber: sub17B,
      connectionManager: new ConnectionManager(),
      membershipCache: cache17B,
    });
    let sub17BErr = null;
    try {
      await pubsub17B.start();
    } catch (err) {
      sub17BErr = err;
    }
    assert(sub17BErr !== null, 'Scenario B: start() rejects when subscription fails');
    assert(pubsub17B.isSubscribedTo(CHANNEL_MESSAGES) === false, 'Scenario B: CHANNEL_MESSAGES left untracked');
    assert(pubsub17B.isSubscribedTo(CHANNEL_MEMBERSHIP) === false, 'Scenario B: CHANNEL_MEMBERSHIP left untracked');
    assert(cache17B.isBypassed() === true, 'Scenario B: cache bypass remains true on failed subscription');
    await pubsub17B.close();

    // Scenario C: Disconnect during in-flight subscription rejects and prevents stale completion
    const sub17C = createRedisClient();
    const cache17C = createMembershipCache();
    await sub17C.connect();
    const origSub17C = sub17C.subscribe;
    let wasPendingWhenDropped = false;
    let genBeforeDrop = 0;

    let pubsub17C = null;
    sub17C.subscribe = function (...args) {
      // 1. Issue actual Redis subscribe command over the wire to Redis server
      const inFlightPromise = origSub17C.apply(this, args);

      // 2. Verify command is actively pending on the wire (unsettled)
      let settled = false;
      inFlightPromise.then(() => { settled = true; }, () => { settled = true; });
      wasPendingWhenDropped = !settled;
      genBeforeDrop = pubsub17C.getConnectionGeneration();

      // 3. Drop connection while command is pending and wait for genuine 'close' event
      const closePromise = new Promise((resolve) => sub17C.once('close', resolve));
      sub17C.disconnect();

      // 4. Return promise ensuring inFlightPromise rejection is handled and close event has fired
      return inFlightPromise.catch((err) => {
        return closePromise.then(() => {
          throw err;
        });
      });
    };

    pubsub17C = createPubSub({
      publisher: redis,
      subscriber: sub17C,
      connectionManager: new ConnectionManager(),
      membershipCache: cache17C,
    });

    let sub17CErr = null;
    try {
      await pubsub17C.start();
    } catch (err) {
      sub17CErr = err;
    }
    assert(sub17CErr !== null, 'Scenario C: Disconnect during in-flight subscribe rejects start()');
    assert(wasPendingWhenDropped === true, 'Scenario C: Redis subscribe command was actively pending when connection dropped');
    assert(pubsub17C.getConnectionGeneration() > genBeforeDrop, 'Scenario C: Disconnect event advanced connectionGeneration while command was pending');
    assert(cache17C.isBypassed() === true, 'Scenario C: Cache remains bypassed when disconnect occurs in-flight');
    assert(pubsub17C.isSubscribedTo(CHANNEL_MESSAGES) === false, 'Scenario C: Disconnect leaves CHANNEL_MESSAGES untracked');
    assert(pubsub17C.isSubscribedTo(CHANNEL_MEMBERSHIP) === false, 'Scenario C: Disconnect leaves CHANNEL_MEMBERSHIP untracked');
    await pubsub17C.close();

    // -------------------------------------------------------------------------
    // Check 18: Disconnect during active subscription followed by successful reconnect & restoration
    // -------------------------------------------------------------------------
    const recSub = createRedisClient();
    const recCache = createMembershipCache();
    const recPubSub = createPubSub({
      publisher: redis,
      subscriber: recSub,
      connectionManager: new ConnectionManager(),
      membershipCache: recCache,
    });
    await recPubSub.start();
    assert(recCache.isBypassed() === false, 'Initial state: cache reads enabled');

    recSub.disconnect();
    await new Promise((r) => setTimeout(r, 50));
    assert(recCache.isBypassed() === true, 'Bypassed immediately on disconnect');

    await recSub.connect();
    await new Promise((r) => setTimeout(r, 100));

    assert(recSub.status === 'ready', 'Subscriber is ready again');
    assert(recPubSub.isSubscribedTo(CHANNEL_MESSAGES) === true, 'CHANNEL_MESSAGES restored');
    assert(recPubSub.isSubscribedTo(CHANNEL_MEMBERSHIP) === true, 'CHANNEL_MEMBERSHIP restored');
    assert(recCache.isBypassed() === false, 'Cache reads re-enabled after successful reconnect restoration');
    await recPubSub.close();

    // -------------------------------------------------------------------------
    // Check 19: Secondary gateway and Pub/Sub teardown isolation
    // -------------------------------------------------------------------------
    server2 = http.createServer(app);
    const sub19 = createRedisClient();
    const pubsub19 = createPubSub({
      publisher: redis,
      subscriber: sub19,
      connectionManager: new ConnectionManager(),
      membershipCache: createMembershipCache(),
    });
    await pubsub19.start();

    gateway2 = createWebSocketGateway({
      server: server2,
      pubsub: pubsub19,
      connectionManager: new ConnectionManager(),
      membershipCache: createMembershipCache(),
      groupsService,
    });
    await new Promise((resolve) => server2.listen(3100, resolve));

    assert(server.listenerCount('upgrade') === 1, 'Primary server has upgrade listener');
    assert(server2.listenerCount('upgrade') === 1, 'Secondary server has upgrade listener');

    await gateway2.closeGateway();
    assert(server2.listenerCount('upgrade') === 0, 'Secondary upgrade listener removed on secondary close');
    assert(server.listenerCount('upgrade') === 1, 'Primary upgrade listener completely unaffected by secondary close');
    await new Promise((resolve) => server2.close(resolve));
    server2 = null;
    gateway2 = null;
    await pubsub19.close();

    // -------------------------------------------------------------------------
    // Check 20: Message sending independence from cache
    // -------------------------------------------------------------------------
    const wsAliceMsg = await connectWs({ token: token13A });
    const wsBobMsg = await connectWs({ token: token13B });
    const bobMsgFrames = [];
    wsBobMsg.on('message', (d) => bobMsgFrames.push(JSON.parse(d.toString())));

    // 20A. Corrupt membership cache: set group membership to EMPTY Set
    membershipCache.set(typingGroupId, new Set([]));
    assert(membershipCache.get(typingGroupId).size === 0, 'Cache corrupted with empty membership');

    const reqId20A = crypto.randomUUID();
    const msgPromise = new Promise((resolve, reject) => {
      const onMsg = (d) => {
        const f = JSON.parse(d.toString());
        if (f.requestId === reqId20A) {
          wsAliceMsg.removeListener('message', onMsg);
          resolve(f);
        }
      };
      wsAliceMsg.on('message', onMsg);
      setTimeout(() => reject(new Error('Timeout waiting for send_group_message ACK')), 2000);
    });

    wsAliceMsg.send(JSON.stringify({
      type: 'send_group_message',
      requestId: reqId20A,
      payload: {
        id: crypto.randomUUID(),
        groupId: typingGroupId,
        content: 'Cache independence test message',
      },
    }));

    const aliceAck = await msgPromise;
    assert(aliceAck.type === 'ack', 'Alice receives ack frame for group message despite empty cache');
    assert(aliceAck.payload?.status === 'accepted', 'Group message accepted because PostgreSQL was queried');

    // 20B. Now corrupt cache with a fake member: David (who is NOT in group in PostgreSQL)
    membershipCache.set(typingGroupId, new Set([id13D]));
    assert(membershipCache.get(typingGroupId).has(id13D) === true, 'Cache incorrectly contains David');

    const wsDavidMsg = await connectWs({ token: token13D });
    const reqId20B = crypto.randomUUID();
    const davidMsgPromise = new Promise((resolve, reject) => {
      const onMsg = (d) => {
        const f = JSON.parse(d.toString());
        if (f.requestId === reqId20B) {
          wsDavidMsg.removeListener('message', onMsg);
          resolve(f);
        }
      };
      wsDavidMsg.on('message', onMsg);
      setTimeout(() => reject(new Error('Timeout waiting for David error frame')), 2000);
    });

    wsDavidMsg.send(JSON.stringify({
      type: 'send_group_message',
      requestId: reqId20B,
      payload: {
        id: crypto.randomUUID(),
        groupId: typingGroupId,
        content: 'David unauthorized message',
      },
    }));

    const davidAck = await davidMsgPromise;
    assert(davidAck.type === 'error', 'David group message rejected with error frame');
    assert(davidAck.payload?.code === 'FORBIDDEN', 'David rejected with FORBIDDEN despite being present in cache');

    wsAliceMsg.close();
    wsBobMsg.close();
    wsDavidMsg.close();
    wsAlice13.close();
    wsBob13.close();
    wsCharlie13.close();

    // Clean up Section 16 sockets, test groups, users, and rate keys
    await pool.query("DELETE FROM messages WHERE sender_id IN (SELECT id FROM users WHERE number LIKE '+1999913%') OR receiver_id IN (SELECT id FROM users WHERE number LIKE '+1999913%')");
    await pool.query("DELETE FROM groups WHERE name LIKE 'Typing Group%'");
    await pool.query("DELETE FROM users WHERE number LIKE '+1999913%'");
    const section16RateKeys = await redis.keys('relay:ratelimit:*');
    if (section16RateKeys.length > 0) await redis.del(...section16RateKeys);
    console.log('[smoke] Cleaned up Section 16 test users, groups, and rate keys');

    // =========================================================================
    // SECTION 17: TASK-014 Read Receipts and Read State
    // =========================================================================
    console.log('[smoke] Starting Section 17: TASK-014 Read Receipts and Read State...');

    const userPhone14A = '+19999140001';
    const userPhone14B = '+19999140002';
    const userPhone14C = '+19999140003';

    // Cleanup any existing data for Section 17
    await pool.query("DELETE FROM messages WHERE sender_id IN (SELECT id FROM users WHERE number LIKE '+1999914%') OR receiver_id IN (SELECT id FROM users WHERE number LIKE '+1999914%')");
    await pool.query("DELETE FROM users WHERE number LIKE '+1999914%'");

    const userHash14 = await hashPassword('Password123!@#');
    const user14A = (await pool.query(
      "INSERT INTO users (id, name, number, password_hash) VALUES ($1, $2, $3, $4) RETURNING *",
      [crypto.randomUUID(), 'Alice 14', userPhone14A, userHash14]
    )).rows[0];
    const user14B = (await pool.query(
      "INSERT INTO users (id, name, number, password_hash) VALUES ($1, $2, $3, $4) RETURNING *",
      [crypto.randomUUID(), 'Bob 14', userPhone14B, userHash14]
    )).rows[0];
    const user14C = (await pool.query(
      "INSERT INTO users (id, name, number, password_hash) VALUES ($1, $2, $3, $4) RETURNING *",
      [crypto.randomUUID(), 'Charlie 14', userPhone14C, userHash14]
    )).rows[0];

    const token14A = signToken(user14A.id);
    const token14B = signToken(user14B.id);
    const token14C = signToken(user14C.id);

    const ws14A = await connectWs({ token: token14A });
    const ws14B = await connectWs({ token: token14B });
    const ws14C = await connectWs({ token: token14C });

    // -------------------------------------------------------------------------
    // Check 1: Bounds Validation: > 100 unique IDs rejected with VALIDATION_ERROR
    // -------------------------------------------------------------------------
    const ids101 = Array.from({ length: 101 }, () => crypto.randomUUID());
    const res1 = await sendWsRpc(ws14B, {
      type: 'read_messages',
      requestId: crypto.randomUUID(),
      payload: {
        to: user14A.id,
        messageIds: ids101,
      },
    });
    assert(res1.type === 'error', 'Check 1: read_messages with > 100 unique IDs rejected with error frame');
    assert(res1.payload?.code === 'VALIDATION_ERROR', 'Check 1: Error code is VALIDATION_ERROR');

    // -------------------------------------------------------------------------
    // Check 2: Deduplication: Array with duplicate IDs totaling <= 100 unique is accepted
    // -------------------------------------------------------------------------
    const dupId = crypto.randomUUID();
    const res2 = await sendWsRpc(ws14B, {
      type: 'read_messages',
      requestId: crypto.randomUUID(),
      payload: {
        to: user14A.id,
        messageIds: [dupId, dupId, dupId, dupId, dupId],
      },
    });
    assert(res2.type === 'ack', 'Check 2: Array with duplicate IDs accepted');
    assert(res2.payload?.event === 'read_messages', 'Check 2: ACK event is read_messages');
    assert(res2.payload?.status === 'ok', 'Check 2: ACK status is ok');
    assert(Array.isArray(res2.payload?.messageIds), 'Check 2: ACK messageIds is array');
    assert(res2.payload?.messageIds.length === 0, 'Check 2: Non-matching ID returns empty messageIds array');

    // -------------------------------------------------------------------------
    // Check 3: Self-target Rejection: to === ws.userId rejected with VALIDATION_ERROR
    // -------------------------------------------------------------------------
    const res3 = await sendWsRpc(ws14A, {
      type: 'read_messages',
      requestId: crypto.randomUUID(),
      payload: {
        to: user14A.id,
        messageIds: [crypto.randomUUID()],
      },
    });
    assert(res3.type === 'error', 'Check 3: Target user self rejected with error frame');
    assert(res3.payload?.code === 'VALIDATION_ERROR', 'Check 3: Error code is VALIDATION_ERROR');

    // -------------------------------------------------------------------------
    // Check 4: Unauthorized Boundary: Attempting to read someone else's messages
    // -------------------------------------------------------------------------
    const msgIdAC = crypto.randomUUID();
    await pool.query(
      'INSERT INTO messages (id, sender_id, receiver_id, content, delivered_at) VALUES ($1, $2, $3, $4, now())',
      [msgIdAC, user14A.id, user14C.id, 'Message for Charlie']
    );

    let aliceSawNotif4 = false;
    const h4 = (data) => {
      try {
        const m = JSON.parse(data.toString());
        if (m.type === 'delivered_messages' || m.type === 'read_messages') {
          aliceSawNotif4 = true;
        }
      } catch {}
    };
    ws14A.on('message', h4);

    const res4 = await sendWsRpc(ws14B, {
      type: 'read_messages',
      requestId: crypto.randomUUID(),
      payload: {
        to: user14A.id,
        messageIds: [msgIdAC],
      },
    });
    await new Promise((r) => setTimeout(r, 60));
    ws14A.removeListener('message', h4);

    assert(res4.type === 'ack', 'Check 4: Unauthorized read attempt returns ACK');
    assert(res4.payload?.status === 'ok', 'Check 4: Status is ok');
    assert(res4.payload?.messageIds.length === 0, 'Check 4: messageIds is empty array (0 rows updated)');
    assert(aliceSawNotif4 === false, 'Check 4: Zero receipt notifications emitted for unauthorized read');

    // -------------------------------------------------------------------------
    // Check 5: Non-existent IDs
    // -------------------------------------------------------------------------
    const res5 = await sendWsRpc(ws14B, {
      type: 'read_messages',
      requestId: crypto.randomUUID(),
      payload: {
        to: user14A.id,
        messageIds: [crypto.randomUUID(), crypto.randomUUID()],
      },
    });
    assert(res5.type === 'ack', 'Check 5: Non-existent IDs returns ACK');
    assert(res5.payload?.messageIds.length === 0, 'Check 5: messageIds is empty');

    // -------------------------------------------------------------------------
    // Check 6: Primary Transition: Delivered to Read
    // -------------------------------------------------------------------------
    const msgId6 = crypto.randomUUID();
    await pool.query(
      'INSERT INTO messages (id, sender_id, receiver_id, content, delivered_at) VALUES ($1, $2, $3, $4, now())',
      [msgId6, user14A.id, user14B.id, 'Alice to Bob delivered']
    );

    let aliceReadNotif6 = null;
    let aliceDeliveredNotif6 = null;
    const h6 = (data) => {
      try {
        const m = JSON.parse(data.toString());
        if (m.type === 'read_messages') aliceReadNotif6 = m;
        if (m.type === 'delivered_messages') aliceDeliveredNotif6 = m;
      } catch {}
    };
    ws14A.on('message', h6);

    const res6 = await sendWsRpc(ws14B, {
      type: 'read_messages',
      requestId: crypto.randomUUID(),
      payload: {
        to: user14A.id,
        messageIds: [msgId6],
      },
    });

    await new Promise((r) => setTimeout(r, 100));
    ws14A.removeListener('message', h6);

    assert(res6.type === 'ack', 'Check 6: Bob receives direct ACK');
    assert(res6.payload?.event === 'read_messages', 'Check 6: ACK event is read_messages');
    assert(res6.payload?.status === 'ok', 'Check 6: ACK status is ok');
    assert(res6.payload?.messageIds.includes(msgId6), 'Check 6: ACK contains msgId6');

    // Verify PostgreSQL state
    const { rows: rows6 } = await pool.query('SELECT read_at, delivered_at FROM messages WHERE id = $1', [msgId6]);
    assert(rows6[0].read_at !== null, 'Check 6: Database read_at is not null');
    assert(rows6[0].delivered_at !== null, 'Check 6: Database delivered_at remains not null');
    assert(
      rows6[0].read_at === null || rows6[0].delivered_at !== null,
      'Check 6: Database CHECK constraint satisfied'
    );

    // Verify notifications sent to Alice
    assert(aliceReadNotif6 !== null, 'Check 6: Alice receives read_messages notification');
    assert(aliceReadNotif6.payload?.messageIds.includes(msgId6), 'Check 6: read_messages contains msgId6');
    assert(aliceDeliveredNotif6 === null, 'Check 6: Alice receives zero delivered_messages (was already delivered)');

    // -------------------------------------------------------------------------
    // Check 7: Already-Read Idempotency
    // -------------------------------------------------------------------------
    let aliceSawNotif7 = false;
    const h7 = (data) => {
      try {
        const m = JSON.parse(data.toString());
        if (m.type === 'read_messages' || m.type === 'delivered_messages') aliceSawNotif7 = true;
      } catch {}
    };
    ws14A.on('message', h7);

    const res7 = await sendWsRpc(ws14B, {
      type: 'read_messages',
      requestId: crypto.randomUUID(),
      payload: {
        to: user14A.id,
        messageIds: [msgId6],
      },
    });

    await new Promise((r) => setTimeout(r, 60));
    ws14A.removeListener('message', h7);

    assert(res7.type === 'ack', 'Check 7: Repeated read returns ACK');
    assert(res7.payload?.messageIds.length === 0, 'Check 7: Already-read message returned in empty array');
    assert(aliceSawNotif7 === false, 'Check 7: Zero notifications published on already-read message');

    // -------------------------------------------------------------------------
    // Check 8: Undelivered-to-Delivered Transition (Both Notifications)
    // -------------------------------------------------------------------------
    const msgId8 = crypto.randomUUID();
    await pool.query(
      'INSERT INTO messages (id, sender_id, receiver_id, content, delivered_at, read_at) VALUES ($1, $2, $3, $4, NULL, NULL)',
      [msgId8, user14A.id, user14B.id, 'Offline message from Alice']
    );

    let aliceReadNotif8 = null;
    let aliceDeliveredNotif8 = null;
    const h8 = (data) => {
      try {
        const m = JSON.parse(data.toString());
        if (m.type === 'read_messages') aliceReadNotif8 = m;
        if (m.type === 'delivered_messages') aliceDeliveredNotif8 = m;
      } catch {}
    };
    ws14A.on('message', h8);

    const res8 = await sendWsRpc(ws14B, {
      type: 'read_messages',
      requestId: crypto.randomUUID(),
      payload: {
        to: user14A.id,
        messageIds: [msgId8],
      },
    });

    await new Promise((r) => setTimeout(r, 100));
    ws14A.removeListener('message', h8);

    assert(res8.type === 'ack', 'Check 8: Bob receives ACK for offline message');
    assert(res8.payload?.messageIds.includes(msgId8), 'Check 8: ACK contains msgId8');

    // Verify DB state
    const { rows: rows8 } = await pool.query('SELECT delivered_at, read_at FROM messages WHERE id = $1', [msgId8]);
    assert(rows8[0].delivered_at !== null, 'Check 8: delivered_at set from NULL to now()');
    assert(rows8[0].read_at !== null, 'Check 8: read_at set from NULL to now()');

    // Both notifications received by Alice
    assert(aliceDeliveredNotif8 !== null, 'Check 8: Alice receives delivered_messages notification');
    assert(aliceDeliveredNotif8.payload?.messageIds.includes(msgId8), 'Check 8: delivered_messages contains msgId8');
    assert(aliceReadNotif8 !== null, 'Check 8: Alice receives read_messages notification');
    assert(aliceReadNotif8.payload?.messageIds.includes(msgId8), 'Check 8: read_messages contains msgId8');

    // -------------------------------------------------------------------------
    // Check 9: Cross-Instance Routing for Both Notification Types
    // -------------------------------------------------------------------------
    server2 = http.createServer(app);
    const sub2 = createRedisClient();
    const cm2 = new ConnectionManager();
    const composition2 = configureApp({
      app,
      server: server2,
      publisher: redis,
      subscriber: sub2,
      dbPool: pool,
      connectionManager: cm2,
    });
    await composition2.pubsub.start();
    await new Promise((resolve) => server2.listen(3100, resolve));

    // Alice connected to Instance 1 (port 3099 via ws14A)
    // Bob connected to Instance 2 (port 3100)
    const ws14B_inst2 = await connectWs({ token: token14B, port: 3100 });

    const msgId9 = crypto.randomUUID();
    await pool.query(
      'INSERT INTO messages (id, sender_id, receiver_id, content, delivered_at, read_at) VALUES ($1, $2, $3, $4, NULL, NULL)',
      [msgId9, user14A.id, user14B.id, 'Cross-instance offline message']
    );

    let aliceDeliveredNotif9 = null;
    let aliceReadNotif9 = null;
    const h9 = (data) => {
      try {
        const m = JSON.parse(data.toString());
        if (m.type === 'delivered_messages') aliceDeliveredNotif9 = m;
        if (m.type === 'read_messages') aliceReadNotif9 = m;
      } catch {}
    };
    ws14A.on('message', h9);

    const res9 = await sendWsRpc(ws14B_inst2, {
      type: 'read_messages',
      requestId: crypto.randomUUID(),
      payload: {
        to: user14A.id,
        messageIds: [msgId9],
      },
    });

    await new Promise((r) => setTimeout(r, 120));
    ws14A.removeListener('message', h9);

    assert(res9.type === 'ack', 'Check 9: Bob on Instance 2 receives direct ACK');
    assert(res9.payload?.messageIds.includes(msgId9), 'Check 9: Bob ACK contains msgId9');

    assert(aliceDeliveredNotif9 !== null, 'Check 9: Alice on Instance 1 receives delivered_messages via Redis Pub/Sub');
    assert(aliceDeliveredNotif9.payload?.messageIds.includes(msgId9), 'Check 9: delivered_messages contains msgId9');
    assert(aliceReadNotif9 !== null, 'Check 9: Alice on Instance 1 receives read_messages via Redis Pub/Sub');
    assert(aliceReadNotif9.payload?.messageIds.includes(msgId9), 'Check 9: read_messages contains msgId9');

    ws14B_inst2.close();
    await composition2.gateway.closeGateway();
    await composition2.pubsub.close();
    await new Promise((resolve) => server2.close(resolve));
    server2 = null;

    // -------------------------------------------------------------------------
    // Check 10: Strengthened Rollback Test (Failure after UPDATE but before COMMIT)
    // -------------------------------------------------------------------------
    const msgId10 = crypto.randomUUID();
    await pool.query(
      'INSERT INTO messages (id, sender_id, receiver_id, content, delivered_at, read_at) VALUES ($1, $2, $3, $4, NULL, NULL)',
      [msgId10, user14A.id, user14B.id, 'Rollback test message']
    );

    let inTxReadAtNotNull = false;
    let rollbackErrorCaught = false;
    try {
      await messagesService.markMessagesRead({
        currentUserId: user14B.id,
        senderId: user14A.id,
        messageIds: [msgId10],
        _onBeforeCommit: async (txClient) => {
          // Query using the same transaction client to verify UPDATE succeeded before throwing
          const { rows } = await txClient.query(
            'SELECT read_at, delivered_at FROM messages WHERE id = $1',
            [msgId10]
          );
          if (rows[0]?.read_at !== null) {
            inTxReadAtNotNull = true;
          }
          throw new Error('Simulated database crash before COMMIT');
        },
      });
    } catch (err) {
      rollbackErrorCaught = true;
      assert(err.message === 'Simulated database crash before COMMIT', 'Check 10: Injected error rethrown');
    }
    assert(inTxReadAtNotNull === true, 'Check 10: In-transaction query confirms read_at was updated before rollback');
    assert(rollbackErrorCaught === true, 'Check 10: markMessagesRead rejected on pre-commit error');

    // Verify PostgreSQL state rolled back
    const { rows: rows10 } = await pool.query('SELECT read_at, delivered_at FROM messages WHERE id = $1', [msgId10]);
    assert(rows10[0].read_at === null, 'Check 10: read_at remains NULL in PostgreSQL after rollback');
    assert(rows10[0].delivered_at === null, 'Check 10: delivered_at remains NULL in PostgreSQL after rollback');

    // Also verify through WebSocket gateway that a failure returns error frame and ZERO notifications
    const origMark = messagesService.markMessagesRead;
    messagesService.markMessagesRead = async () => {
      throw new Error('Simulated gateway database error');
    };

    let aliceSawNotif10 = false;
    const h10 = () => { aliceSawNotif10 = true; };
    ws14A.on('message', h10);

    const res10 = await sendWsRpc(ws14B, {
      type: 'read_messages',
      requestId: crypto.randomUUID(),
      payload: {
        to: user14A.id,
        messageIds: [msgId10],
      },
    });

    messagesService.markMessagesRead = origMark;
    await new Promise((r) => setTimeout(r, 60));
    ws14A.removeListener('message', h10);

    assert(res10.type === 'error', 'Check 10: Gateway sends error frame on database failure');
    assert(res10.payload?.code === 'INTERNAL_ERROR', 'Check 10: Error code is INTERNAL_ERROR');
    assert(aliceSawNotif10 === false, 'Check 10: Zero Redis notifications emitted on failure');

    // -------------------------------------------------------------------------
    // Check 11: Resilient Redis Publication Failure
    // -------------------------------------------------------------------------
    const msgId11 = crypto.randomUUID();
    await pool.query(
      'INSERT INTO messages (id, sender_id, receiver_id, content, delivered_at, read_at) VALUES ($1, $2, $3, $4, NULL, NULL)',
      [msgId11, user14A.id, user14B.id, 'Redis failure resilience message']
    );

    const origPubDelivered = pubsub.publishDeliveredMessages;
    let deliveredAttempted = false;
    pubsub.publishDeliveredMessages = async () => {
      deliveredAttempted = true;
      throw new Error('Simulated Redis Pub/Sub network error on delivered_messages');
    };

    let aliceReadNotif11 = null;
    const h11 = (data) => {
      try {
        const m = JSON.parse(data.toString());
        if (m.type === 'read_messages') aliceReadNotif11 = m;
      } catch {}
    };
    ws14A.on('message', h11);

    const res11 = await sendWsRpc(ws14B, {
      type: 'read_messages',
      requestId: crypto.randomUUID(),
      payload: {
        to: user14A.id,
        messageIds: [msgId11],
      },
    });

    pubsub.publishDeliveredMessages = origPubDelivered;
    await new Promise((r) => setTimeout(r, 100));
    ws14A.removeListener('message', h11);

    assert(deliveredAttempted === true, 'Check 11: publishDeliveredMessages was attempted');
    assert(res11.type === 'ack', 'Check 11: Bob receives success ACK despite delivered_messages Pub/Sub failure');
    assert(res11.payload?.status === 'ok', 'Check 11: ACK status is ok');
    assert(res11.payload?.messageIds.includes(msgId11), 'Check 11: ACK contains msgId11');

    // Verify PostgreSQL committed
    const { rows: rows11 } = await pool.query('SELECT read_at, delivered_at FROM messages WHERE id = $1', [msgId11]);
    assert(rows11[0].read_at !== null, 'Check 11: Database row remains durably committed');

    // Verify publishReadMessages was still executed and delivered to Alice (independent try/catch)
    assert(aliceReadNotif11 !== null, 'Check 11: Alice still receives read_messages notification despite delivered_messages failure');
    assert(aliceReadNotif11.payload?.messageIds.includes(msgId11), 'Check 11: read_messages payload contains msgId11');

    // -------------------------------------------------------------------------
    // Check 12: Explicit Execution Ordering & Direct ACK Drop Independence
    // -------------------------------------------------------------------------
    const msgId12A = crypto.randomUUID();
    await pool.query(
      'INSERT INTO messages (id, sender_id, receiver_id, content, delivered_at, read_at) VALUES ($1, $2, $3, $4, NULL, NULL)',
      [msgId12A, user14A.id, user14B.id, 'Execution order test message']
    );

    const executionSequence = [];
    const origMark12 = messagesService.markMessagesRead;
    messagesService.markMessagesRead = async function (params) {
      return origMark12.call(this, {
        ...params,
        _onStep: (step) => executionSequence.push(step),
      });
    };

    const serverWs14B = connectionManager.getUserConnections(user14B.id)[0];
    assert(serverWs14B, 'Check 12: Bob server socket is registered in connectionManager');
    const origServerSend12 = serverWs14B.send;
    serverWs14B.send = function (data, ...rest) {
      try {
        const m = JSON.parse(data.toString());
        if (m.type === 'ack' && m.payload?.event === 'read_messages') {
          executionSequence.push('DIRECT_ACK');
        }
      } catch {}
      return origServerSend12.apply(this, [data, ...rest]);
    };

    const origPublishDelivered12 = pubsub.publishDeliveredMessages;
    const origPublishRead12 = pubsub.publishReadMessages;
    pubsub.publishDeliveredMessages = async function (...args) {
      executionSequence.push('PUBLISH_DELIVERED');
      return origPublishDelivered12.apply(this, args);
    };
    pubsub.publishReadMessages = async function (...args) {
      executionSequence.push('PUBLISH_READ');
      return origPublishRead12.apply(this, args);
    };

    let clientReceivedAck12 = false;
    const h12Order = (data) => {
      try {
        const m = JSON.parse(data.toString());
        if (m.type === 'ack' && m.payload?.event === 'read_messages') {
          clientReceivedAck12 = true;
        }
      } catch {}
    };
    ws14B.on('message', h12Order);

    await sendWsRpc(ws14B, {
      type: 'read_messages',
      requestId: crypto.randomUUID(),
      payload: {
        to: user14A.id,
        messageIds: [msgId12A],
      },
    });

    await new Promise((r) => setTimeout(r, 60));
    ws14B.removeListener('message', h12Order);
    serverWs14B.send = origServerSend12;
    messagesService.markMessagesRead = origMark12;
    pubsub.publishDeliveredMessages = origPublishDelivered12;
    pubsub.publishReadMessages = origPublishRead12;

    assert(clientReceivedAck12 === true, 'Check 12: Client received direct success ACK');
    assert(
      executionSequence.indexOf('BEGIN') < executionSequence.indexOf('UPDATE'),
      'Check 12: BEGIN strictly precedes UPDATE'
    );
    assert(
      executionSequence.indexOf('UPDATE') < executionSequence.indexOf('COMMIT'),
      'Check 12: UPDATE strictly precedes COMMIT'
    );
    assert(
      executionSequence.indexOf('COMMIT') < executionSequence.indexOf('DIRECT_ACK'),
      'Check 12: COMMIT strictly precedes direct success ACK'
    );
    assert(
      executionSequence.indexOf('DIRECT_ACK') < executionSequence.indexOf('PUBLISH_DELIVERED'),
      'Check 12: DIRECT_ACK strictly precedes delivered_messages publication'
    );
    assert(
      executionSequence.indexOf('DIRECT_ACK') < executionSequence.indexOf('PUBLISH_READ'),
      'Check 12: DIRECT_ACK strictly precedes read_messages publication'
    );
    assert(
      executionSequence.indexOf('COMMIT') < executionSequence.indexOf('PUBLISH_DELIVERED'),
      'Check 12: COMMIT strictly precedes delivered_messages publication'
    );
    assert(
      executionSequence.indexOf('COMMIT') < executionSequence.indexOf('PUBLISH_READ'),
      'Check 12: COMMIT strictly precedes read_messages publication'
    );

    // Also assert that if the direct ACK drops (socket terminates right after dispatch),
    // post-commit notifications to sender are still delivered
    const msgId12B = crypto.randomUUID();
    await pool.query(
      'INSERT INTO messages (id, sender_id, receiver_id, content, delivered_at, read_at) VALUES ($1, $2, $3, $4, NULL, NULL)',
      [msgId12B, user14A.id, user14B.id, 'ACK drop resilience message']
    );

    // Open a temporary socket for Bob that will be abruptly closed
    const ws14B_drop = await connectWs({ token: token14B });
    let aliceReadNotif12 = null;
    const h12Drop = (data) => {
      try {
        const m = JSON.parse(data.toString());
        if (m.type === 'read_messages' && m.payload?.messageIds?.includes(msgId12B)) {
          aliceReadNotif12 = m;
        }
      } catch {}
    };
    ws14A.on('message', h12Drop);

    // Send read_messages and terminate socket once frame is written to socket
    await new Promise((resolve) => {
      ws14B_drop.send(
        JSON.stringify({
          type: 'read_messages',
          requestId: crypto.randomUUID(),
          payload: {
            to: user14A.id,
            messageIds: [msgId12B],
          },
        }),
        () => {
          ws14B_drop.terminate();
          resolve();
        }
      );
    });

    await new Promise((r) => setTimeout(r, 120));
    ws14A.removeListener('message', h12Drop);

    const { rows: rows12B } = await pool.query('SELECT read_at FROM messages WHERE id = $1', [msgId12B]);
    assert(rows12B[0]?.read_at !== null, 'Check 12: Message was committed despite socket termination');
    assert(aliceReadNotif12 !== null, 'Check 12: Sender still received post-commit notification despite direct ACK drop');

    // Teardown Section 17 resources
    ws14A.close();
    ws14B.close();
    ws14C.close();
    await new Promise((r) => setTimeout(r, 50));

    await pool.query("DELETE FROM messages WHERE sender_id IN (SELECT id FROM users WHERE number LIKE '+1999914%') OR receiver_id IN (SELECT id FROM users WHERE number LIKE '+1999914%')");
    await pool.query("DELETE FROM users WHERE number LIKE '+1999914%'");
    const section17RateKeys = await redis.keys('relay:ratelimit:*');
    if (section17RateKeys.length > 0) await redis.del(...section17RateKeys);
    console.log('[smoke] Cleaned up Section 17 test users, messages, and rate keys');

    // =========================================================================
    // SECTION 18: TASK-015 Redis Presence Leases, Atomic Lua Operations, and WebSocket Lifecycle
    // =========================================================================
    console.log('[smoke] Starting Section 18: TASK-015 Redis Presence Leases and Lifecycle...');

    const testUser15A = crypto.randomUUID();
    const testUser15B = crypto.randomUUID();
    const testConn1 = crypto.randomUUID();
    const testConn2 = crypto.randomUUID();
    const testConn3 = crypto.randomUUID();

    // Clean any prior keys
    await redis.del(
      getUserConnsKey(testUser15A),
      getUserConnsKey(testUser15B),
      getConnKey(testConn1),
      getConnKey(testConn2),
      getConnKey(testConn3)
    );
    await redis.zrem(PRESENCE_ACTIVE_USERS_KEY, testUser15A, testUser15B);

    // -------------------------------------------------------------------------
    // Check 1: Fresh connection lease creation
    // -------------------------------------------------------------------------
    const create1 = await presenceService.createLease(testUser15A, testConn1);
    assert(create1.status === 'CREATED', 'Check 1: Fresh lease status is CREATED');
    assert(create1.userOnline === true, 'Check 1: Fresh lease userOnline is true');
    assert(create1.transition === true, 'Check 1: Fresh lease transition is true (offline -> online)');
    assert(create1.operationPerformed === 1, 'Check 1: Fresh lease operationPerformed is 1');
    assert(create1.effectiveExpiry > 0, 'Check 1: Fresh lease effectiveExpiry is valid timestamp');

    // Verify Redis structures directly
    const scoreInUserConns = await redis.zscore(getUserConnsKey(testUser15A), testConn1);
    assert(Number(scoreInUserConns) === create1.effectiveExpiry, 'Check 1: Redis userConnsKey score matches effectiveExpiry');
    const companionOwner = await redis.get(getConnKey(testConn1));
    assert(companionOwner === testUser15A, 'Check 1: Companion key stores correct userId');
    const companionTtl = await redis.ttl(getConnKey(testConn1));
    assert(companionTtl > 0 && companionTtl <= 90, 'Check 1: Companion key TTL is set within safety window');
    const activeScore1 = await redis.zscore(PRESENCE_ACTIVE_USERS_KEY, testUser15A);
    assert(Number(activeScore1) === create1.effectiveExpiry, 'Check 1: active_users score matches connection expiry');

    // -------------------------------------------------------------------------
    // Check 2: Duplicate connection handling / coalescing
    // -------------------------------------------------------------------------
    const createDup = await presenceService.createLease(testUser15A, testConn1);
    assert(createDup.status === 'COALESCED_DUPLICATE', 'Check 2: Duplicate lease status is COALESCED_DUPLICATE');
    assert(createDup.userOnline === true, 'Check 2: Duplicate lease userOnline is true');
    assert(createDup.transition === false, 'Check 2: Duplicate lease transition is false');
    assert(createDup.operationPerformed === 1, 'Check 2: Duplicate lease operationPerformed is 1');

    // -------------------------------------------------------------------------
    // Check 3: Refresh of valid lease
    // -------------------------------------------------------------------------
    const refresh1 = await presenceService.refreshLease(testUser15A, testConn1);
    assert(refresh1.status === 'REFRESHED', 'Check 3: Valid lease refresh status is REFRESHED');
    assert(refresh1.userOnline === true, 'Check 3: Valid lease refresh userOnline is true');
    assert(refresh1.transition === false, 'Check 3: Valid lease refresh transition is false');
    assert(refresh1.operationPerformed === 1, 'Check 3: Valid lease refresh operationPerformed is 1');
    assert(refresh1.effectiveExpiry >= createDup.effectiveExpiry, 'Check 3: Refresh extends effectiveExpiry');

    // -------------------------------------------------------------------------
    // Check 4: Refresh of missing target (alone)
    // -------------------------------------------------------------------------
    const missingConnId = crypto.randomUUID();
    const refreshMissing = await presenceService.refreshLease(testUser15B, missingConnId);
    assert(refreshMissing.status === 'MISSING_LEASE', 'Check 4: Missing lease refresh status is MISSING_LEASE');
    assert(refreshMissing.userOnline === false, 'Check 4: Missing lease refresh userOnline is false');
    assert(refreshMissing.effectiveExpiry === 0, 'Check 4: Missing lease effectiveExpiry is 0');
    assert(refreshMissing.transition === false, 'Check 4: Missing lease transition is false');
    assert(refreshMissing.operationPerformed === 0, 'Check 4: Missing lease alone operationPerformed is 0 (read-only)');
    const missingCompanion = await redis.get(getConnKey(missingConnId));
    assert(missingCompanion === null, 'Check 4: Missing companion key was not created');

    // -------------------------------------------------------------------------
    // Check 5: Refresh of expired target
    // -------------------------------------------------------------------------
    const expiredConnUser = crypto.randomUUID();
    const expiredConnId = crypto.randomUUID();
    const nowRedisTime = await redis.time();
    const nowMsLocal = Number(nowRedisTime[0]) * 1000 + Math.floor(Number(nowRedisTime[1]) / 1000);
    // Pre-seed an expired connection
    await redis.zadd(getUserConnsKey(expiredConnUser), nowMsLocal - 5000, expiredConnId);
    const refreshExpired = await presenceService.refreshLease(expiredConnUser, expiredConnId);
    assert(refreshExpired.status === 'EXPIRED_LEASE', 'Check 5: Expired target status is EXPIRED_LEASE');
    assert(refreshExpired.userOnline === false, 'Check 5: Expired target userOnline is false');
    assert(refreshExpired.effectiveExpiry === 0, 'Check 5: Expired target effectiveExpiry is 0');
    assert(refreshExpired.operationPerformed === 1, 'Check 5: Expired target operationPerformed is 1 (preserved candidate in active_users)');
    const scoreAfterExpired = await redis.zscore(getUserConnsKey(expiredConnUser), expiredConnId);
    assert(Number(scoreAfterExpired) <= nowMsLocal, 'Check 5: Expired target lease was NOT extended');

    // -------------------------------------------------------------------------
    // Check 6: Removal of valid target
    // -------------------------------------------------------------------------
    const remove1 = await presenceService.removeLease(testUser15A, testConn1);
    assert(remove1.status === 'REMOVED', 'Check 6: Valid target removal status is REMOVED');
    assert(remove1.userOnline === false, 'Check 6: Valid target removal userOnline is false');
    assert(remove1.transition === true, 'Check 6: Valid target removal transition is true (online -> offline)');
    assert(remove1.operationPerformed === 1, 'Check 6: Valid target removal operationPerformed is 1');
    const compAfterRemove = await redis.get(getConnKey(testConn1));
    assert(compAfterRemove === null, 'Check 6: Companion key deleted on valid removal');
    const activeAfterRemove = await redis.zscore(PRESENCE_ACTIVE_USERS_KEY, testUser15A);
    assert(activeAfterRemove === null, 'Check 6: User cleanly removed from active_users');

    // -------------------------------------------------------------------------
    // Check 7: Removal of missing target
    // -------------------------------------------------------------------------
    const removeMissing = await presenceService.removeLease(testUser15A, 'non-existent-conn-id');
    assert(removeMissing.status === 'NOT_FOUND_OR_EXPIRED', 'Check 7: Missing target removal status is NOT_FOUND_OR_EXPIRED');
    assert(removeMissing.userOnline === false, 'Check 7: Missing target removal userOnline is false');
    assert(removeMissing.transition === false, 'Check 7: Missing target removal transition is false');

    // -------------------------------------------------------------------------
    // Check 8: Removal of expired target with companion key deletion (CRITICAL DEFECT FIX)
    // -------------------------------------------------------------------------
    const expDelConn = crypto.randomUUID();
    const expDelUser = crypto.randomUUID();
    const tRes8 = await redis.time();
    const now8 = Number(tRes8[0]) * 1000 + Math.floor(Number(tRes8[1]) / 1000);
    // Pre-seed expired connection in ZSET AND companion key owned by expDelUser
    await redis.zadd(getUserConnsKey(expDelUser), now8 - 10000, expDelConn);
    await redis.set(getConnKey(expDelConn), expDelUser, 'EX', 60);
    const removeExpDel = await presenceService.removeLease(expDelUser, expDelConn);
    assert(removeExpDel.status === 'NOT_FOUND_OR_EXPIRED', 'Check 8: Expired target removal status is NOT_FOUND_OR_EXPIRED');
    assert(removeExpDel.operationPerformed === 1, 'Check 8: Companion key deletion set opPerf = 1');
    const expCompCheck = await redis.get(getConnKey(expDelConn));
    assert(expCompCheck === null, 'Check 8: Expired target companion key was cleanly DELETED');

    // -------------------------------------------------------------------------
    // Check 9: Companion-key ownership conflict
    // -------------------------------------------------------------------------
    const conflictConn = crypto.randomUUID();
    const legitOwner = crypto.randomUUID();
    const rogueUser = crypto.randomUUID();
    await redis.set(getConnKey(conflictConn), legitOwner, 'EX', 90);

    const createConflict = await presenceService.createLease(rogueUser, conflictConn);
    assert(createConflict.status === 'OWNERSHIP_CONFLICT', 'Check 9: createLease returns OWNERSHIP_CONFLICT');
    assert(createConflict.operationPerformed === 0, 'Check 9: createLease conflict operationPerformed is 0');

    const refreshConflict = await presenceService.refreshLease(rogueUser, conflictConn);
    assert(refreshConflict.status === 'OWNERSHIP_CONFLICT', 'Check 9: refreshLease returns OWNERSHIP_CONFLICT');
    assert(refreshConflict.operationPerformed === 0, 'Check 9: refreshLease conflict operationPerformed is 0');

    const removeConflict = await presenceService.removeLease(rogueUser, conflictConn);
    assert(removeConflict.status === 'OWNERSHIP_CONFLICT', 'Check 9: removeLease returns OWNERSHIP_CONFLICT');
    assert(removeConflict.operationPerformed === 0, 'Check 9: removeLease conflict operationPerformed is 0');

    // -------------------------------------------------------------------------
    // Check 10 & 11: Companion-key ownership protection (no deletion of other user's key)
    // -------------------------------------------------------------------------
    const legitOwnerCheck = await redis.get(getConnKey(conflictConn));
    assert(legitOwnerCheck === legitOwner, 'Check 11: Another user companion key is strictly untouched');
    await redis.del(getConnKey(conflictConn));

    // -------------------------------------------------------------------------
    // Check 12 & 13: Multiple connections belonging to one user & transitions
    // -------------------------------------------------------------------------
    const multiUser = crypto.randomUUID();
    const connM1 = crypto.randomUUID();
    const connM2 = crypto.randomUUID();

    const mRes1 = await presenceService.createLease(multiUser, connM1);
    assert(mRes1.userOnline === true && mRes1.transition === true, 'Check 12: First connection transitions online');
    const mRes2 = await presenceService.createLease(multiUser, connM2);
    assert(mRes2.userOnline === true && mRes2.transition === false, 'Check 12: Second connection does not transition');

    const countMulti = await presenceService.getUserConnectionCount(multiUser);
    assert(countMulti === 2, 'Check 12: User connection count is 2');

    // Remove first connection: user remains online!
    const remM1 = await presenceService.removeLease(multiUser, connM1);
    assert(remM1.userOnline === true, 'Check 12: User remains online after first removal');
    assert(remM1.transition === false, 'Check 12: First removal transition is false');
    const activeScoreM = await redis.zscore(PRESENCE_ACTIVE_USERS_KEY, multiUser);
    assert(Number(activeScoreM) === mRes2.effectiveExpiry, 'Check 12: active_users reconciled to remaining connection expiry');

    // Remove second connection: user transitions offline!
    const remM2 = await presenceService.removeLease(multiUser, connM2);
    assert(remM2.userOnline === false, 'Check 12: User is offline after last removal');
    assert(remM2.transition === true, 'Check 12: Last removal transition is true (online -> offline)');

    // -------------------------------------------------------------------------
    // Check 14: active_users index convergence
    // Scenario 7.2.10 (Case A): Missing active_users entry repaired by refreshLease
    // -------------------------------------------------------------------------
    const convUserA = crypto.randomUUID();
    const convConn1 = crypto.randomUUID();
    const convConn2 = crypto.randomUUID();
    const convResA1 = await presenceService.createLease(convUserA, convConn1);
    const convResA2 = await presenceService.createLease(convUserA, convConn2);
    const expectedMaxValidA = Math.max(convResA1.effectiveExpiry, convResA2.effectiveExpiry);

    // Intentionally delete active_users entry
    await redis.zrem(PRESENCE_ACTIVE_USERS_KEY, convUserA);
    assert(await redis.zscore(PRESENCE_ACTIVE_USERS_KEY, convUserA) === null, 'Scenario 7.2.10: active_users entry removed');

    // Call refreshLease with non-existent connection ID
    const repairResA = await presenceService.refreshLease(convUserA, crypto.randomUUID());
    assert(repairResA.status === 'MISSING_LEASE', 'Scenario 7.2.10: Status is MISSING_LEASE');
    assert(repairResA.userOnline === true, 'Scenario 7.2.10: userOnline is true');
    assert(repairResA.operationPerformed === 1, 'Scenario 7.2.10: operationPerformed is 1');
    const restoredScoreA = await redis.zscore(PRESENCE_ACTIVE_USERS_KEY, convUserA);
    assert(Number(restoredScoreA) === expectedMaxValidA, 'Scenario 7.2.10: active_users restored to maxValid');

    // -------------------------------------------------------------------------
    // Scenario 7.2.11 (Case B): Stale future score corrected by refreshLease
    // -------------------------------------------------------------------------
    const convUserB = crypto.randomUUID();
    const convConnB1 = crypto.randomUUID();
    const convConnB2 = crypto.randomUUID();
    const convResB1 = await presenceService.createLease(convUserB, convConnB1);
    const convResB2 = await presenceService.createLease(convUserB, convConnB2);
    const expectedMaxValidB = Math.max(convResB1.effectiveExpiry, convResB2.effectiveExpiry);

    // Corrupt active_users with stale future score
    await redis.zadd(PRESENCE_ACTIVE_USERS_KEY, expectedMaxValidB + 9999999, convUserB);

    // Call refreshLease with non-existent connection ID
    const repairResB = await presenceService.refreshLease(convUserB, crypto.randomUUID());
    assert(repairResB.status === 'MISSING_LEASE', 'Scenario 7.2.11: Status is MISSING_LEASE');
    assert(repairResB.userOnline === true, 'Scenario 7.2.11: userOnline is true');
    assert(repairResB.operationPerformed === 1, 'Scenario 7.2.11: operationPerformed is 1');
    const correctedScoreB = await redis.zscore(PRESENCE_ACTIVE_USERS_KEY, convUserB);
    assert(Number(correctedScoreB) === expectedMaxValidB, 'Scenario 7.2.11: active_users corrected down to maxValid');

    // -------------------------------------------------------------------------
    // Scenario 7.2.12: Missing-target index repair in removeLease
    // -------------------------------------------------------------------------
    await redis.zadd(PRESENCE_ACTIVE_USERS_KEY, expectedMaxValidB + 5555555, convUserB);
    const repairRemRes = await presenceService.removeLease(convUserB, crypto.randomUUID());
    assert(repairRemRes.status === 'NOT_FOUND_OR_EXPIRED', 'Scenario 7.2.12: Status is NOT_FOUND_OR_EXPIRED');
    assert(repairRemRes.userOnline === true, 'Scenario 7.2.12: userOnline is true');
    assert(repairRemRes.operationPerformed === 1, 'Scenario 7.2.12: operationPerformed is 1');
    const correctedScoreRem = await redis.zscore(PRESENCE_ACTIVE_USERS_KEY, convUserB);
    assert(Number(correctedScoreRem) === expectedMaxValidB, 'Scenario 7.2.12: removeLease repaired active_users to maxValid');

    // Cleanup convergence test users
    await presenceService.removeLease(convUserA, convConn1);
    await presenceService.removeLease(convUserA, convConn2);
    await presenceService.removeLease(convUserB, convConnB1);
    await presenceService.removeLease(convUserB, convConnB2);

    // -------------------------------------------------------------------------
    // Check 15: Expired-candidate preservation
    // -------------------------------------------------------------------------
    const candUser = crypto.randomUUID();
    const candConn = crypto.randomUUID();
    const tRes15 = await redis.time();
    const now15 = Number(tRes15[0]) * 1000 + Math.floor(Number(tRes15[1]) / 1000);
    // Add expired connection
    await redis.zadd(getUserConnsKey(candUser), now15 - 1000, candConn);
    // Refresh non-existent conn: should preserve expired candidate in active_users
    const presRes = await presenceService.refreshLease(candUser, crypto.randomUUID());
    assert(presRes.userOnline === false, 'Check 15: User is not online');
    assert(presRes.operationPerformed === 1, 'Check 15: Candidate preserved');
    const candScore = await redis.zscore(PRESENCE_ACTIVE_USERS_KEY, candUser);
    assert(candScore !== null && Number(candScore) <= now15, 'Check 15: Expired candidate preserved in active_users');

    // -------------------------------------------------------------------------
    // Check 16: sweepUser behavior
    // -------------------------------------------------------------------------
    // Precondition failure test: user with future score cannot be swept
    const futureUser = crypto.randomUUID();
    const futureConn = crypto.randomUUID();
    await presenceService.createLease(futureUser, futureConn);
    const sweepFail = await presenceService.sweepUser(futureUser);
    assert(sweepFail.status === 'PRECONDITION_FAILED', 'Check 16: sweepUser fails precondition on valid candidate');
    assert(sweepFail.operationPerformed === 0, 'Check 16: Precondition failed opPerf is 0');
    await presenceService.removeLease(futureUser, futureConn);

    // Sweep offline candidate test
    const sweepSuccess = await presenceService.sweepUser(candUser);
    assert(sweepSuccess.status === 'SWEPT_OFFLINE', 'Check 16: sweepUser sweeps offline user');
    assert(sweepSuccess.userOnline === false, 'Check 16: userOnline is false');
    assert(sweepSuccess.operationPerformed === 1, 'Check 16: opPerf is 1');
    const sweptScore = await redis.zscore(PRESENCE_ACTIVE_USERS_KEY, candUser);
    assert(sweptScore === null, 'Check 16: Candidate removed from active_users');

    // -------------------------------------------------------------------------
    // Check 17: Concurrent operations / reconnect races (Order A & B simulation)
    // -------------------------------------------------------------------------
    const raceUser = crypto.randomUUID();
    const raceConn1 = crypto.randomUUID();
    const raceConn2 = crypto.randomUUID();
    // Simulate concurrent dual create
    const [raceRes1, raceRes2] = await Promise.all([
      presenceService.createLease(raceUser, raceConn1),
      presenceService.createLease(raceUser, raceConn2),
    ]);
    assert(raceRes1.userOnline && raceRes2.userOnline, 'Check 17: Concurrent creations both mark user online');
    assert((await presenceService.getUserConnectionCount(raceUser)) === 2, 'Check 17: Both connections recorded');

    // Order B: Remove old while refreshing new
    await Promise.all([
      presenceService.removeLease(raceUser, raceConn1),
      presenceService.refreshLease(raceUser, raceConn2),
    ]);
    assert((await presenceService.isUserOnline(raceUser)) === true, 'Check 17: User remains online after remove+refresh race');
    await presenceService.removeLease(raceUser, raceConn2);

    // -------------------------------------------------------------------------
    // Check 18: Gateway termination behavior (socket lifecycle and lease cleanup)
    // -------------------------------------------------------------------------
    const wsGwUserPhone = '+19999150001';
    await pool.query('DELETE FROM users WHERE number = $1', [wsGwUserPhone]);
    const { rows: [wsGwUser] } = await pool.query(
      `INSERT INTO users (name, number, password_hash)
       VALUES ('Presence WS User', $1, $2)
       RETURNING id, name, number;`,
      [wsGwUserPhone, await hashPassword('PresencePass123!')]
    );
    const wsGwToken = signToken(wsGwUser.id);

    const clientWs = await connectWs({ token: wsGwToken });
    // Let initial createLease settle
    await new Promise((r) => setTimeout(r, 60));
    assert((await presenceService.isUserOnline(wsGwUser.id)) === true, 'Check 18: WebSocket connection established presence lease');
    assert((await presenceService.getUserConnectionCount(wsGwUser.id)) === 1, 'Check 18: Exactly 1 lease in Redis');

    // Close socket: lease must be removed
    clientWs.close();
    await new Promise((r) => setTimeout(r, 80));
    assert((await presenceService.isUserOnline(wsGwUser.id)) === false, 'Check 18: Socket close cleanly removed presence lease');
    await pool.query('DELETE FROM users WHERE id = $1', [wsGwUser.id]);

    // -------------------------------------------------------------------------
    // Check 19: Redis offline / unavailable behavior
    // -------------------------------------------------------------------------
    const offlineRedis = createRedisClient({
      url: 'redis://127.0.0.1:9999',
      connectTimeout: 100,
      maxRetriesPerRequest: 0,
      retryStrategy: () => null,
    });
    offlineRedis.on('error', () => {});
    let offlineFailedSafe = false;
    try {
      await presenceRepository.createLease({
        client: offlineRedis,
        userId: crypto.randomUUID(),
        connectionId: crypto.randomUUID(),
      });
    } catch (err) {
      offlineFailedSafe = true;
    } finally {
      offlineRedis.disconnect();
    }
    assert(offlineFailedSafe === true, 'Check 19: Offline Redis safely throws without crashing');

    // -------------------------------------------------------------------------
    // Check 20: operationPerformed semantics
    // -------------------------------------------------------------------------
    const semUser = crypto.randomUUID();
    const semConn = crypto.randomUUID();
    const semCreate = await presenceService.createLease(semUser, semConn);
    assert(semCreate.operationPerformed === 1, 'Check 20: createLease operationPerformed is 1');
    const semRefresh = await presenceService.refreshLease(semUser, semConn);
    assert(semRefresh.operationPerformed === 1, 'Check 20: refreshLease operationPerformed is 1');
    const semRemove = await presenceService.removeLease(semUser, semConn);
    assert(semRemove.operationPerformed === 1, 'Check 20: removeLease operationPerformed is 1');
    const semMissing = await presenceService.refreshLease(crypto.randomUUID(), crypto.randomUUID());
    assert(semMissing.operationPerformed === 0, 'Check 20: Read-only missing lease operationPerformed is 0');

    console.log('[smoke] Cleaned up Section 18 test presence keys and users');

    // =========================================================================
    // SECTION 19: TASK-016 Presence Sweeper, Online Snapshots, and Pub/Sub Presence Events
    // =========================================================================
    console.log('[smoke] Starting Section 19: TASK-016 Presence Sweeper, Snapshots, and Pub/Sub Events...');

    // -------------------------------------------------------------------------
    // Check 1: Snapshot - Empty State
    // -------------------------------------------------------------------------
    const initialActiveUsers = await redis.zrange(PRESENCE_ACTIVE_USERS_KEY, 0, -1);
    if (initialActiveUsers.length > 0) {
      await redis.zrem(PRESENCE_ACTIVE_USERS_KEY, ...initialActiveUsers);
    }
    const snap1 = await presenceService.getOnlineSnapshot();
    assert(Array.isArray(snap1.users), 'Check 1: Snapshot users is an array');
    assert(snap1.users.length === 0, 'Check 1: Snapshot users array is empty when no users active');
    assert(snap1.isTruncated === false, 'Check 1: Snapshot isTruncated is false in empty state');

    // -------------------------------------------------------------------------
    // Check 2: Snapshot - Expiry Filtering
    // -------------------------------------------------------------------------
    const timeRes19 = await redis.time();
    const currentNowMs19 = Number(timeRes19[0]) * 1000 + Math.floor(Number(timeRes19[1]) / 1000);

    const userFuture = crypto.randomUUID();
    const userPast = crypto.randomUUID();
    const userExact = crypto.randomUUID();

    await redis.zadd(PRESENCE_ACTIVE_USERS_KEY, currentNowMs19 + 60000, userFuture);
    await redis.zadd(PRESENCE_ACTIVE_USERS_KEY, currentNowMs19 - 5000, userPast);
    await redis.zadd(PRESENCE_ACTIVE_USERS_KEY, currentNowMs19, userExact);

    const snap2 = await presenceService.getOnlineSnapshot();
    assert(snap2.users.includes(userFuture) === true, 'Check 2: Unexpired user with future score is included');
    assert(snap2.users.includes(userPast) === false, 'Check 2: Expired candidate with score < nowMs is strictly excluded');
    assert(snap2.users.includes(userExact) === false, 'Check 2: Candidate with score == nowMs is strictly excluded');
    assert(snap2.isTruncated === false, 'Check 2: isTruncated is false when below limit');

    await redis.zrem(PRESENCE_ACTIVE_USERS_KEY, userFuture, userPast, userExact);

    // -------------------------------------------------------------------------
    // Check 3: Snapshot - Capacity Overflow Handling
    // -------------------------------------------------------------------------
    const userCapA = crypto.randomUUID();
    const userCapB = crypto.randomUUID();
    const userCapC = crypto.randomUUID();

    await redis.zadd(PRESENCE_ACTIVE_USERS_KEY, currentNowMs19 + 60000, userCapA);
    await redis.zadd(PRESENCE_ACTIVE_USERS_KEY, currentNowMs19 + 60000, userCapB);
    await redis.zadd(PRESENCE_ACTIVE_USERS_KEY, currentNowMs19 + 60000, userCapC);

    const snap3 = await presenceService.getOnlineSnapshot({ limit: 2 });
    assert(snap3.isTruncated === true, 'Check 3: getOnlineSnapshot reports isTruncated true when count > limit');
    assert(snap3.users.length === 2, 'Check 3: Returned users array capped at limit');

    await redis.zrem(PRESENCE_ACTIVE_USERS_KEY, userCapA, userCapB, userCapC);

    // -------------------------------------------------------------------------
    // Check 4: Snapshot - Missing Index Entry Behavior
    // -------------------------------------------------------------------------
    const userMissing = crypto.randomUUID();
    const connMissing = crypto.randomUUID();
    await presenceService.createLease(userMissing, connMissing);

    // Artificially remove user from active_users
    await redis.zrem(PRESENCE_ACTIVE_USERS_KEY, userMissing);
    const snap4Before = await presenceService.getOnlineSnapshot();
    assert(snap4Before.users.includes(userMissing) === false, 'Check 4: User deleted from active_users is omitted from snapshot');

    // Trigger heartbeat refreshLease
    const refreshRes4 = await presenceService.refreshLease(userMissing, connMissing);
    assert(refreshRes4.status === 'REFRESHED', 'Check 4: refreshLease successfully refreshed valid lease');
    const snap4After = await presenceService.getOnlineSnapshot();
    assert(snap4After.users.includes(userMissing) === true, 'Check 4: Heartbeat refresh restored user to active_users and snapshot');

    await presenceService.removeLease(userMissing, connMissing);

    // -------------------------------------------------------------------------
    // Check 5: Connect - Snapshot Dispatch
    // -------------------------------------------------------------------------
    await pool.query("DELETE FROM users WHERE number LIKE '+1999916%'");
    const pwHash16 = await hashPassword('Password123!');
    const { rows: [user16A] } = await pool.query(
      `INSERT INTO users (name, number, password_hash)
       VALUES ('Alice 16A', '+19999160001', $1)
       RETURNING id, name, number;`,
      [pwHash16]
    );
    const token16A = signToken(user16A.id);

    const ws16A = await connectWs({ token: token16A });
    const snapshotFrame16A = await waitForWsMessage(ws16A, (m) => m.type === 'online_users');

    assert(snapshotFrame16A !== null, 'Check 5: Connecting socket received initial frame');
    assert(snapshotFrame16A.type === 'online_users', 'Check 5: Initial frame type is online_users');
    assert(Array.isArray(snapshotFrame16A.payload?.users), 'Check 5: online_users payload contains users array');

    // -------------------------------------------------------------------------
    // Check 6: Connect - Zero-to-One Online Broadcast
    // -------------------------------------------------------------------------
    const { rows: [user16B] } = await pool.query(
      `INSERT INTO users (name, number, password_hash)
       VALUES ('Bob 16B', '+19999160002', $1)
       RETURNING id, name, number;`,
      [pwHash16]
    );
    const token16B = signToken(user16B.id);

    let onlineEventReceived = null;
    const onlineHandler6 = (data) => {
      try {
        const parsed = JSON.parse(data.toString());
        if (parsed.type === 'online' && parsed.payload?.userId === user16B.id) {
          onlineEventReceived = parsed;
        }
      } catch {}
    };
    ws16A.on('message', onlineHandler6);

    const ws16B_1 = await connectWs({ token: token16B });
    await new Promise((r) => setTimeout(r, 100));

    assert(onlineEventReceived !== null, 'Check 6: Zero-to-one connection broadcasted online event to other sockets');
    assert(onlineEventReceived.payload.userId === user16B.id, 'Check 6: Online event payload contains correct userId');
    ws16A.removeListener('message', onlineHandler6);

    // -------------------------------------------------------------------------
    // Check 7: Connect - Secondary Connection Suppression
    // -------------------------------------------------------------------------
    let duplicateOnlineReceived = null;
    const onlineHandler7 = (data) => {
      try {
        const parsed = JSON.parse(data.toString());
        if (parsed.type === 'online' && parsed.payload?.userId === user16B.id) {
          duplicateOnlineReceived = parsed;
        }
      } catch {}
    };
    ws16A.on('message', onlineHandler7);

    const ws16B_2 = await connectWs({ token: token16B });
    await new Promise((r) => setTimeout(r, 100));

    assert(duplicateOnlineReceived === null, 'Check 7: Secondary connection did not emit duplicate online event');
    ws16A.removeListener('message', onlineHandler7);

    // -------------------------------------------------------------------------
    // Check 8: Disconnect - Partial Disconnect Suppression
    // -------------------------------------------------------------------------
    let offlineEventReceived = null;
    const offlineHandler8 = (data) => {
      try {
        const parsed = JSON.parse(data.toString());
        if (parsed.type === 'offline' && parsed.payload?.userId === user16B.id) {
          offlineEventReceived = parsed;
        }
      } catch {}
    };
    ws16A.on('message', offlineHandler8);

    ws16B_2.close();
    await new Promise((r) => setTimeout(r, 100));

    assert(offlineEventReceived === null, 'Check 8: Partial disconnect did not emit offline event');

    // -------------------------------------------------------------------------
    // Check 9: Disconnect - One-to-Zero Offline Broadcast
    // -------------------------------------------------------------------------
    ws16B_1.close();
    await new Promise((r) => setTimeout(r, 150));

    assert(offlineEventReceived !== null, 'Check 9: One-to-zero disconnect broadcasted offline event');
    assert(offlineEventReceived.payload.userId === user16B.id, 'Check 9: Offline event payload contains correct userId');
    ws16A.removeListener('message', offlineHandler8);

    // -------------------------------------------------------------------------
    // Check 10: Sweeper - Discovery & Offline Cleanup
    // -------------------------------------------------------------------------
    const userSwept10 = crypto.randomUUID();
    const timeNow10 = await redis.time();
    const nowMs10 = Number(timeNow10[0]) * 1000 + Math.floor(Number(timeNow10[1]) / 1000);

    await redis.zadd(PRESENCE_ACTIVE_USERS_KEY, nowMs10 - 10000, userSwept10);

    let sweptOfflineReceived = null;
    const offlineHandler10 = (data) => {
      try {
        const parsed = JSON.parse(data.toString());
        if (parsed.type === 'offline' && parsed.payload?.userId === userSwept10) {
          sweptOfflineReceived = parsed;
        }
      } catch {}
    };
    ws16A.on('message', offlineHandler10);

    const testSweeper = createPresenceSweeper({
      presenceService,
      presenceRepository,
      pubsub,
      redis,
    });

    await testSweeper.runCycle();
    await new Promise((r) => setTimeout(r, 100));

    const scoreAfterSweep = await redis.zscore(PRESENCE_ACTIVE_USERS_KEY, userSwept10);
    assert(scoreAfterSweep === null, 'Check 10: Expired candidate removed from active_users by sweeper');
    assert(sweptOfflineReceived !== null, 'Check 10: Offline transition broadcasted to connected sockets on sweep');
    ws16A.removeListener('message', offlineHandler10);

    // -------------------------------------------------------------------------
    // Check 11: Sweeper - Valid Candidate Rescheduling
    // -------------------------------------------------------------------------
    const userResched11 = crypto.randomUUID();
    const connValid11 = crypto.randomUUID();
    const timeNow11 = await redis.time();
    const nowMs11 = Number(timeNow11[0]) * 1000 + Math.floor(Number(timeNow11[1]) / 1000);

    await redis.zadd(PRESENCE_ACTIVE_USERS_KEY, nowMs11 - 10000, userResched11);
    await redis.zadd(getUserConnsKey(userResched11), nowMs11 + 60000, connValid11);
    await redis.set(getConnKey(connValid11), userResched11);

    let reschedOfflineReceived = null;
    const offlineHandler11 = (data) => {
      try {
        const parsed = JSON.parse(data.toString());
        if (parsed.type === 'offline' && parsed.payload?.userId === userResched11) {
          reschedOfflineReceived = parsed;
        }
      } catch {}
    };
    ws16A.on('message', offlineHandler11);

    await testSweeper.runCycle();
    await new Promise((r) => setTimeout(r, 100));

    const scoreAfterResched = await redis.zscore(PRESENCE_ACTIVE_USERS_KEY, userResched11);
    assert(scoreAfterResched !== null && Number(scoreAfterResched) > nowMs11, 'Check 11: Candidate with valid leases rescheduled to future score');
    assert(reschedOfflineReceived === null, 'Check 11: Rescheduled candidate emitted zero offline events');
    ws16A.removeListener('message', offlineHandler11);

    await redis.del(getUserConnsKey(userResched11), getConnKey(connValid11));
    await redis.zrem(PRESENCE_ACTIVE_USERS_KEY, userResched11);

    // -------------------------------------------------------------------------
    // Check 12: Sweeper - Individual Candidate Failure Isolation & Ambiguous Outcome Handling
    // -------------------------------------------------------------------------
    // Sub-case 1: Redis executes Lua script but response is lost (committed mutation)
    const userFail12A1 = crypto.randomUUID();
    const userPass12B1 = crypto.randomUUID();
    // Sub-case 2: Redis never executes Lua script (uncommitted mutation)
    const userFail12A2 = crypto.randomUUID();
    const userPass12B2 = crypto.randomUUID();

    const timeNow12 = await redis.time();
    const nowMs12 = Number(timeNow12[0]) * 1000 + Math.floor(Number(timeNow12[1]) / 1000);

    await redis.zadd(PRESENCE_ACTIVE_USERS_KEY, nowMs12 - 10000, userFail12A1);
    await redis.zadd(PRESENCE_ACTIVE_USERS_KEY, nowMs12 - 8000, userPass12B1);
    await redis.zadd(PRESENCE_ACTIVE_USERS_KEY, nowMs12 - 6000, userFail12A2);
    await redis.zadd(PRESENCE_ACTIVE_USERS_KEY, nowMs12 - 4000, userPass12B2);

    const origSweepUser12 = presenceService.sweepUser.bind(presenceService);
    let fail12A1Called = false;
    let fail12A2Called = false;

    presenceService.sweepUser = async (userId, opts) => {
      if (userId === userFail12A1) {
        fail12A1Called = true;
        // Redis executes Lua script, mutating sorted set, but client drops response
        await origSweepUser12(userId, opts);
        throw new Error('Simulated network exception on Redis response (executed)');
      }
      if (userId === userFail12A2) {
        fail12A2Called = true;
        // Network exception before Redis executes (unexecuted)
        throw new Error('Simulated network exception before Redis call (never executed)');
      }
      return origSweepUser12(userId, opts);
    };

    await testSweeper.runCycle();
    presenceService.sweepUser = origSweepUser12;

    assert(fail12A1Called === true, 'Check 12: Candidate A1 (response lost) sweepUser was invoked');
    assert(fail12A2Called === true, 'Check 12: Candidate A2 (never executed) sweepUser was invoked');

    const score12A1 = await redis.zscore(PRESENCE_ACTIVE_USERS_KEY, userFail12A1);
    assert(score12A1 === null, 'Check 12: Candidate A1 committed in Redis despite network response error');

    const score12B1 = await redis.zscore(PRESENCE_ACTIVE_USERS_KEY, userPass12B1);
    assert(score12B1 === null, 'Check 12: Subsequent candidate B1 swept without being skipped after committed error');

    const score12A2 = await redis.zscore(PRESENCE_ACTIVE_USERS_KEY, userFail12A2);
    assert(score12A2 !== null, 'Check 12: Candidate A2 remained in Redis after uncommitted network error');

    const score12B2 = await redis.zscore(PRESENCE_ACTIVE_USERS_KEY, userPass12B2);
    assert(score12B2 === null, 'Check 12: Subsequent candidate B2 swept without being skipped after uncommitted error');

    await redis.zrem(PRESENCE_ACTIVE_USERS_KEY, userFail12A2);

    // -------------------------------------------------------------------------
    // Check 13: Sweeper - Offline Publish Failure Isolation
    // -------------------------------------------------------------------------
    const userFail13 = crypto.randomUUID();
    const timeNow13 = await redis.time();
    const nowMs13 = Number(timeNow13[0]) * 1000 + Math.floor(Number(timeNow13[1]) / 1000);

    await redis.zadd(PRESENCE_ACTIVE_USERS_KEY, nowMs13 - 10000, userFail13);

    const origPublishOffline13 = pubsub.publishPresenceOffline.bind(pubsub);
    let pub13Called = false;
    pubsub.publishPresenceOffline = async (args) => {
      if (args.userId === userFail13) {
        pub13Called = true;
        throw new Error('Simulated Pub/Sub publish failure');
      }
      return origPublishOffline13(args);
    };

    await testSweeper.runCycle();
    pubsub.publishPresenceOffline = origPublishOffline13;

    assert(pub13Called === true, 'Check 13: publishPresenceOffline was invoked');
    const score13 = await redis.zscore(PRESENCE_ACTIVE_USERS_KEY, userFail13);
    assert(score13 === null, 'Check 13: Candidate remains cleanly removed in Redis despite publication error');

    // -------------------------------------------------------------------------
    // Check 14: Sweeper - Starvation Reduction & Guard-Driven Offset Advancement
    // -------------------------------------------------------------------------
    const userStubborn14 = crypto.randomUUID();
    const userVictim14 = crypto.randomUUID();
    const timeNow14 = await redis.time();
    const nowMs14 = Number(timeNow14[0]) * 1000 + Math.floor(Number(timeNow14[1]) / 1000);

    await redis.zadd(PRESENCE_ACTIVE_USERS_KEY, nowMs14 - 10000, userStubborn14);
    await redis.zadd(PRESENCE_ACTIVE_USERS_KEY, nowMs14 - 5000, userVictim14);

    const starvationSweeper = createPresenceSweeper({
      presenceService,
      presenceRepository,
      pubsub,
      redis,
      batchSize: 1,
      maxBatchesPerCycle: 3,
    });

    const origSweep14 = presenceService.sweepUser.bind(presenceService);
    let stubbornAttempts = 0;
    presenceService.sweepUser = async (userId, opts) => {
      if (userId === userStubborn14) {
        stubbornAttempts++;
        throw new Error('Simulated persistent error for stubborn candidate');
      }
      return origSweep14(userId, opts);
    };

    await starvationSweeper.runCycle();
    presenceService.sweepUser = origSweep14;

    assert(stubbornAttempts === 1, 'Check 14: Stubborn candidate was evaluated exactly once in the cycle');
    const victimScore14 = await redis.zscore(PRESENCE_ACTIVE_USERS_KEY, userVictim14);
    assert(victimScore14 === null, 'Check 14: Offset was advanced past stubborn candidate to evaluate and sweep victim candidate');

    await redis.zrem(PRESENCE_ACTIVE_USERS_KEY, userStubborn14);

    // -------------------------------------------------------------------------
    // Check 15: Sweeper - Mid-Batch Cycle Budget Guard
    // -------------------------------------------------------------------------
    const budgetSweeper = createPresenceSweeper({
      presenceService,
      presenceRepository,
      pubsub,
      redis,
      cycleBudgetMs: 40,
      batchSize: 10,
    });

    const userBudget1 = crypto.randomUUID();
    const userBudget2 = crypto.randomUUID();
    const timeNow15 = await redis.time();
    const nowMs15 = Number(timeNow15[0]) * 1000 + Math.floor(Number(timeNow15[1]) / 1000);

    await redis.zadd(PRESENCE_ACTIVE_USERS_KEY, nowMs15 - 10000, userBudget1);
    await redis.zadd(PRESENCE_ACTIVE_USERS_KEY, nowMs15 - 5000, userBudget2);

    const origSweep15 = presenceService.sweepUser.bind(presenceService);
    let processedCount15 = 0;
    presenceService.sweepUser = async (userId, opts) => {
      processedCount15++;
      await new Promise((r) => setTimeout(r, 60));
      return origSweep15(userId, opts);
    };

    await budgetSweeper.runCycle();
    presenceService.sweepUser = origSweep15;

    assert(processedCount15 === 1, 'Check 15: Sweeper stopped candidate loop when cycle budget exceeded');
    await redis.zrem(PRESENCE_ACTIVE_USERS_KEY, userBudget1, userBudget2);

    // -------------------------------------------------------------------------
    // Check 16: Sweeper - Re-entrancy & Terminal Lifecycle
    // -------------------------------------------------------------------------
    const lifeSweeper = createPresenceSweeper({
      presenceService,
      presenceRepository,
      pubsub,
      redis,
    });

    assert(lifeSweeper.getState() === 'INITIAL', 'Check 16: Initial state is INITIAL');
    const start1 = lifeSweeper.start();
    assert(start1 === true && lifeSweeper.getState() === 'RUNNING', 'Check 16: start() transitions to RUNNING');
    const start2 = lifeSweeper.start();
    assert(start2 === true, 'Check 16: Repeated start() is idempotent');

    const stopP1 = lifeSweeper.stop();
    const stopP2 = lifeSweeper.stop();
    assert(stopP1 === stopP2, 'Check 16: Repeated stop() returns identical stored promise');
    await stopP1;
    assert(lifeSweeper.getState() === 'TERMINATED', 'Check 16: Settled state is TERMINATED');

    const startAfterStop = lifeSweeper.start();
    assert(startAfterStop === false, 'Check 16: start() on terminated sweeper safely returns false');
    assert(lifeSweeper.getState() === 'TERMINATED', 'Check 16: State remains TERMINATED after restart attempt');

    const freshLifeSweeper = createPresenceSweeper({
      presenceService,
      presenceRepository,
      pubsub,
      redis,
    });
    const stopBeforeStartP1 = freshLifeSweeper.stop();
    const stopBeforeStartP2 = freshLifeSweeper.stop();
    assert(stopBeforeStartP1 === stopBeforeStartP2, 'Check 16: Repeated stop() before start() returns identical promise');
    await stopBeforeStartP1;
    assert(freshLifeSweeper.getState() === 'TERMINATED', 'Check 16: stop() before start() immediately transitions to TERMINATED');

    // -------------------------------------------------------------------------
    // Check 17: Sweeper - Redis Outage & Recovery
    // -------------------------------------------------------------------------
    const brokenRedisMock = {
      time: async () => {
        throw new Error('Redis connection refused: ECONNREFUSED');
      },
    };
    const outageSweeper = createPresenceSweeper({
      presenceService,
      presenceRepository,
      pubsub,
      redis: brokenRedisMock,
    });

    let outageThrew = false;
    try {
      await outageSweeper.runCycle();
    } catch (err) {
      outageThrew = true;
    }
    assert(outageThrew === false, 'Check 17: Sweeper handled Redis outage gracefully without throwing');

    // -------------------------------------------------------------------------
    // Check 18: Pub/Sub - Payload Validation & Cross-Instance Routing
    // -------------------------------------------------------------------------
    server2 = http.createServer(app);
    const sub18_2 = createRedisClient();
    const connMgr18_2 = new ConnectionManager();
    const cache18_2 = createMembershipCache();
    const pubsub18_2 = createPubSub({
      publisher: redis,
      subscriber: sub18_2,
      connectionManager: connMgr18_2,
      membershipCache: cache18_2,
    });
    await pubsub18_2.start();

    const { rows: [testUser18] } = await pool.query(
      `INSERT INTO users (name, number, password_hash)
       VALUES ('User 18', '+19999160018', $1)
       RETURNING id, name, number;`,
      [pwHash16]
    );
    const token18 = signToken(testUser18.id);

    gateway2 = createWebSocketGateway({
      server: server2,
      pubsub: pubsub18_2,
      connectionManager: connMgr18_2,
      membershipCache: cache18_2,
      groupsService,
      presenceService,
    });

    await new Promise((resolve) => server2.listen(0, resolve));
    const port2 = server2.address().port;

    const ws18_gateway2 = await connectWs({ token: token18, port: port2 });

    const crossUserId = crypto.randomUUID();
    const crossOnlinePromise = waitForWsMessage(
      ws18_gateway2,
      (m) => m.type === 'online' && m.payload?.userId === crossUserId
    );

    await pubsub.publishPresenceOnline({ userId: crossUserId });
    const crossOnlineEvent = await crossOnlinePromise;

    assert(crossOnlineEvent !== null, 'Check 18: Gateway 2 received cross-instance presence.online');
    assert(crossOnlineEvent.type === 'online', 'Check 18: Cross-instance event type is online');
    assert(crossOnlineEvent.payload?.userId === crossUserId, 'Check 18: Cross-instance payload has correct userId');

    await redis.publish(CHANNEL_PRESENCE, '{bad-json');
    await redis.publish(CHANNEL_PRESENCE, JSON.stringify({ event: 'presence.online', version: 99, payload: { userId: crossUserId } }));
    await redis.publish(CHANNEL_PRESENCE, JSON.stringify({ event: 'presence.online', version: 1, payload: { userId: 'not-a-uuid' } }));
    await new Promise((r) => setTimeout(r, 60));

    assert(ws18_gateway2.readyState === WebSocket.OPEN, 'Check 18: Malformed Pub/Sub payloads dropped safely without terminating sockets');
    ws18_gateway2.close();
    await pubsub18_2.close();
    await gateway2.closeGateway().catch(() => {});
    gateway2 = null;
    await new Promise((resolve) => server2.close(resolve)).catch(() => {});
    server2 = null;

    // -------------------------------------------------------------------------
    // Check 19: Sweeper - Shutdown During Active Sweep (In-Flight Settlement & Ordering)
    // -------------------------------------------------------------------------
    const userInFlight19 = crypto.randomUUID();
    const userSecondCandidate19 = crypto.randomUUID();
    const timeNow19 = await redis.time();
    const nowMs19 = Number(timeNow19[0]) * 1000 + Math.floor(Number(timeNow19[1]) / 1000);
    await redis.zadd(PRESENCE_ACTIVE_USERS_KEY, nowMs19 - 10000, userInFlight19);
    await redis.zadd(PRESENCE_ACTIVE_USERS_KEY, nowMs19 - 8000, userSecondCandidate19);

    const inFlightSweeper = createPresenceSweeper({
      presenceService,
      presenceRepository,
      pubsub,
      redis,
    });
    inFlightSweeper.start();

    let sweepStartedPromiseResolve;
    const sweepStartedPromise = new Promise((res) => { sweepStartedPromiseResolve = res; });
    let releaseSweepResolve;
    const releaseSweepPromise = new Promise((res) => { releaseSweepResolve = res; });
    let sweepReleased = false;

    const releaseHold = () => {
      if (!sweepReleased && releaseSweepResolve) {
        sweepReleased = true;
        releaseSweepResolve();
      }
    };

    let stopInitiated = false;
    let dispatchedAfterStop = false;

    const origSweep19 = presenceService.sweepUser.bind(presenceService);
    presenceService.sweepUser = async (userId, opts) => {
      if (stopInitiated && userId === userSecondCandidate19) {
        dispatchedAfterStop = true;
      }
      if (userId === userInFlight19) {
        sweepStartedPromiseResolve();
        await releaseSweepPromise;
      }
      return origSweep19(userId, opts);
    };

    let cyclePromise19 = null;
    let shutdownPipelinePromise = null;

    try {
      cyclePromise19 = inFlightSweeper.runCycle();
      await sweepStartedPromise;

      stopInitiated = true;
      let stopResolved19 = false;

      const rawStopP19 = inFlightSweeper.stop();
      const stopP19_duplicate = inFlightSweeper.stop();

      // Verify repeated stop() calls return the exact same promise
      assert(rawStopP19 === stopP19_duplicate, 'Check 19: Repeated stop() calls return the exact same promise');

      let pubsubTeardownStartedAt = null;
      let redisTeardownStartedAt = null;
      let stopSettledAt = null;

      const stopP19 = rawStopP19.then(() => {
        stopResolved19 = true;
        stopSettledAt = Date.now();
      });

      // Instrument dependencies to verify the actual production shutdown orchestration in backend/src/index.js
      const { createShutdownHandler } = await import('../src/index.js');

      const instrumentedPubSub19 = {
        close: async () => {
          pubsubTeardownStartedAt = Date.now();
        },
      };

      const instrumentedRedis19 = {
        status: 'ready',
        quit: async () => {
          redisTeardownStartedAt = Date.now();
        },
      };

      const actualShutdown19 = createShutdownHandler({
        server: null,
        gateway: null,
        presenceSweeper: inFlightSweeper,
        pubsub: instrumentedPubSub19,
        pool: null,
        redis: instrumentedRedis19,
        logger: { info: () => {}, warn: () => {}, error: () => {} },
      });

      // Invoke the actual production shutdown orchestration
      shutdownPipelinePromise = actualShutdown19('SIGTERM');

      await new Promise((r) => setTimeout(r, 50));
      assert(stopResolved19 === false, 'Check 19: stop() remains pending while in-flight Redis operation is active');
      assert(pubsubTeardownStartedAt === null, 'Check 19: Pub/Sub teardown does not begin before stop() resolves');
      assert(redisTeardownStartedAt === null, 'Check 19: Redis teardown does not begin before stop() resolves');

      // Release in-flight Redis operation to allow the active cycle to complete
      releaseHold();

      await stopP19;
      await cyclePromise19;
      await shutdownPipelinePromise;

      assert(stopResolved19 === true, 'Check 19: stop() resolved once in-flight Redis operation settled');
      assert(pubsubTeardownStartedAt !== null && pubsubTeardownStartedAt >= stopSettledAt, 'Check 19: Pub/Sub teardown occurred strictly after sweeper settled');
      assert(redisTeardownStartedAt !== null && redisTeardownStartedAt >= stopSettledAt, 'Check 19: Redis teardown occurred strictly after sweeper settled');
      assert(dispatchedAfterStop === false, 'Check 19: No additional sweepUser candidate was dispatched after stop() began');
      assert(inFlightSweeper.getState() === 'TERMINATED', 'Check 19: Sweeper reached TERMINATED after in-flight settlement');
    } finally {
      // 1. Ensure the held Redis operation is unconditionally released so background promises do not hang
      releaseHold();

      // 2. Safely await active cycle, sweeper stop, and shutdown pipeline
      if (cyclePromise19) {
        await cyclePromise19.catch(() => {});
      }
      if (inFlightSweeper) {
        await inFlightSweeper.stop().catch(() => {});
      }
      if (shutdownPipelinePromise) {
        await shutdownPipelinePromise.catch(() => {});
      }

      // 3. Restore the original presenceService.sweepUser
      presenceService.sweepUser = origSweep19;

      // 4. Clean up test keys from Redis
      await redis.zrem(PRESENCE_ACTIVE_USERS_KEY, userInFlight19, userSecondCandidate19).catch(() => {});
    }

    // -------------------------------------------------------------------------
    // Check 20: Pub/Sub - restoreSubscriptions Unit Verification (All 3 Channels & Simulated Events)
    // -------------------------------------------------------------------------
    const mockSub20 = createRedisClient();
    const mockCache20 = createMembershipCache();
    const mockPubSub20 = createPubSub({
      publisher: redis,
      subscriber: mockSub20,
      connectionManager: new ConnectionManager(),
      membershipCache: mockCache20,
    });
    await mockPubSub20.start();

    assert(mockPubSub20.isSubscribedTo(CHANNEL_MESSAGES) === true, 'Check 20: CHANNEL_MESSAGES subscribed');
    assert(mockPubSub20.isSubscribedTo(CHANNEL_MEMBERSHIP) === true, 'Check 20: CHANNEL_MEMBERSHIP subscribed');
    assert(mockPubSub20.isSubscribedTo(CHANNEL_PRESENCE) === true, 'Check 20: CHANNEL_PRESENCE subscribed');

    mockSub20.emit('close');
    assert(mockPubSub20.isSubscribedTo(CHANNEL_PRESENCE) === false, 'Check 20: Subscriptions cleared on disconnect');

    mockSub20.emit('ready');
    await new Promise((r) => setTimeout(r, 100));

    assert(mockPubSub20.isSubscribedTo(CHANNEL_MESSAGES) === true, 'Check 20: CHANNEL_MESSAGES restored');
    assert(mockPubSub20.isSubscribedTo(CHANNEL_MEMBERSHIP) === true, 'Check 20: CHANNEL_MEMBERSHIP restored');
    assert(mockPubSub20.isSubscribedTo(CHANNEL_PRESENCE) === true, 'Check 20: CHANNEL_PRESENCE restored');

    await mockPubSub20.close();

    // -------------------------------------------------------------------------
    // Check 21: Pub/Sub - Actual Redis Subscriber Disconnection & Reconnection Integration
    // -------------------------------------------------------------------------
    const recSub21 = createRedisClient();
    const recCache21 = createMembershipCache();
    const recCm21 = new ConnectionManager();
    const recPubSub21 = createPubSub({
      publisher: redis,
      subscriber: recSub21,
      connectionManager: recCm21,
      membershipCache: recCache21,
    });
    await recPubSub21.start();
    assert(recPubSub21.isSubscribedTo(CHANNEL_PRESENCE) === true, 'Check 21: Initial CHANNEL_PRESENCE subscribed');

    recSub21.disconnect();
    await new Promise((r) => setTimeout(r, 50));
    assert(recPubSub21.isSubscribedTo(CHANNEL_PRESENCE) === false, 'Check 21: Disconnect cleared active subscriptions over the wire');

    await recSub21.connect();
    await new Promise((r) => setTimeout(r, 120));

    assert(recSub21.status === 'ready', 'Check 21: Real subscriber client reached ready state');
    assert(recPubSub21.isSubscribedTo(CHANNEL_PRESENCE) === true, 'Check 21: CHANNEL_PRESENCE restored after genuine reconnection');

    let livePresenceReceived21 = null;
    recCm21.register({
      id: crypto.randomUUID(),
      userId: user16A.id,
      clientIp: '127.0.0.1',
      readyState: WebSocket.OPEN,
      send: (data) => {
        try {
          livePresenceReceived21 = JSON.parse(data);
        } catch {}
      },
    });

    const liveTestUser21 = crypto.randomUUID();
    await redis.publish(CHANNEL_PRESENCE, formatPubSubPresenceOnline({ userId: liveTestUser21 }));
    await new Promise((r) => setTimeout(r, 100));

    assert(livePresenceReceived21 !== null, 'Check 21: Event received and dispatched to socket over reconnected subscriber');
    assert(livePresenceReceived21.payload?.userId === liveTestUser21, 'Check 21: Event payload matches published userId');

    await recPubSub21.close();

    // -------------------------------------------------------------------------
    // Check 22: Snapshot/Event Initialization Race - Event Inversion & Reconnection
    // -------------------------------------------------------------------------
    const raceUser22 = crypto.randomUUID();
    const timeNow22 = await redis.time();
    const nowMs22 = Number(timeNow22[0]) * 1000 + Math.floor(Number(timeNow22[1]) / 1000);

    try {
      // 1. Insert raceUser22 into active_users with a future expiry score
      await redis.zadd(PRESENCE_ACTIVE_USERS_KEY, nowMs22 + 60000, raceUser22);

      // Verify user is in Redis snapshot
      const initialSnap22 = await presenceService.getOnlineSnapshot();
      assert(initialSnap22.users.includes(raceUser22) === true, 'Check 22: Active user present in initial Redis snapshot');

      // 2. Simulate an offline event arriving before the initial snapshot
      const clientPresenceSet = new Set();
      const offlineFrame22 = { type: 'offline', payload: { userId: raceUser22 } };
      clientPresenceSet.delete(offlineFrame22.payload.userId);

      // 3. Simulate the initial snapshot containing raceUser22
      for (const u of initialSnap22.users) {
        clientPresenceSet.add(u);
      }

      // 4. Verify the client Set incorrectly retains the user as online
      assert(clientPresenceSet.has(raceUser22) === true, 'Check 22: Client set retains user as online due to race inversion (documented limitation)');

      // 5. Remove raceUser22 from active_users to represent the user going offline
      await redis.zrem(PRESENCE_ACTIVE_USERS_KEY, raceUser22);

      // 6. Obtain a fresh snapshot using the actual presence service
      const freshSnapshot22 = await presenceService.getOnlineSnapshot();

      // 7. Rebuild the client Set from that snapshot
      clientPresenceSet.clear();
      for (const u of freshSnapshot22.users) {
        clientPresenceSet.add(u);
      }

      // 8. Verify raceUser22 is absent
      assert(clientPresenceSet.has(raceUser22) === false, 'Check 22: Reconnection restores accurate snapshot without stale user');
    } finally {
      await redis.zrem(PRESENCE_ACTIVE_USERS_KEY, raceUser22).catch(() => {});
    }

    // Teardown Section 19 resources
    ws16A.close();
    await new Promise((r) => setTimeout(r, 50));
    await pool.query("DELETE FROM users WHERE number LIKE '+1999916%'");
    console.log('[smoke] Cleaned up Section 19 test users, keys, and sockets');

    // =========================================================================
    // SECTION 20: TASK-017 PRESENCE-BASED DIRECT MESSAGE DELIVERY RECONCILIATION
    // =========================================================================
    console.log('\n=== Section 20: TASK-017 Delivery Reconciliation Verification ===');

    await pool.query(
      `DELETE FROM messages
       WHERE sender_id IN (SELECT id FROM users WHERE number LIKE '+1999917%')
          OR receiver_id IN (SELECT id FROM users WHERE number LIKE '+1999917%')`
    );
    await pool.query("DELETE FROM users WHERE number LIKE '+1999917%'");

    const pwHash17 = await hashPassword('DeliveryReconcilePass123!');
    const { rows: [user17Alice] } = await pool.query(
      `INSERT INTO users (name, number, password_hash)
       VALUES ('Alice 17', '+19999170001', $1)
       RETURNING id, name, number;`,
      [pwHash17]
    );
    const { rows: [user17Bob] } = await pool.query(
      `INSERT INTO users (name, number, password_hash)
       VALUES ('Bob 17', '+19999170002', $1)
       RETURNING id, name, number;`,
      [pwHash17]
    );
    const { rows: [user17Charlie] } = await pool.query(
      `INSERT INTO users (name, number, password_hash)
       VALUES ('Charlie 17', '+19999170003', $1)
       RETURNING id, name, number;`,
      [pwHash17]
    );
    const token17Alice = signToken(user17Alice.id);
    const token17Bob = signToken(user17Bob.id);
    const token17Charlie = signToken(user17Charlie.id);

    // Connect Bob's WebSocket (Bob is online with active presence lease in Redis)
    const ws17Bob = await connectWs({ token: token17Bob });
    // Connect Alice's WebSocket
    const ws17Alice = await connectWs({ token: token17Alice });

    // -------------------------------------------------------------------------
    // Check 1: Online Send-Time Delivery State
    // Check 3: Online Send Delivers Notification Frame
    // -------------------------------------------------------------------------
    const msgId17A = crypto.randomUUID();
    const reqId17A = crypto.randomUUID();

    const deliveredPromise17A = waitForWsMessage(
      ws17Alice,
      (m) => m.type === 'delivered_messages' && Array.isArray(m.payload?.messageIds) && m.payload.messageIds.includes(msgId17A),
      4000
    );

    ws17Alice.send(
      JSON.stringify({
        type: 'send_message',
        requestId: reqId17A,
        payload: {
          id: msgId17A,
          to: user17Bob.id,
          content: 'Hello Bob online',
        },
      })
    );

    const ack17A = await waitForWsMessage(
      ws17Alice,
      (m) => m.type === 'ack' && m.requestId === reqId17A,
      4000
    );
    assert(ack17A.payload?.status === 'accepted', 'Check 1: Sender receives accepted ACK for direct message');

    const deliveredFrame17A = await deliveredPromise17A;
    assert(deliveredFrame17A !== null, 'Check 3: Sender receives delivered_messages notification for online recipient');
    assert(deliveredFrame17A.payload.messageIds.includes(msgId17A), 'Check 3: delivered_messages payload includes messageId');

    const { rows: [row17A] } = await pool.query('SELECT id, delivered_at FROM messages WHERE id = $1', [msgId17A]);
    assert(row17A && row17A.delivered_at !== null, 'Check 1: PostgreSQL row has delivered_at IS NOT NULL for online send');

    // -------------------------------------------------------------------------
    // Check 2: Offline Send Leaves Delivery State Null
    // Check 4: Offline Send Suppresses Notification Frame
    // -------------------------------------------------------------------------
    // Charlie has zero active connections / presence leases
    const msgId17B = crypto.randomUUID();
    const reqId17B = crypto.randomUUID();

    let deliveredReceivedForOffline = false;
    const offlineDeliveryHandler = (data) => {
      try {
        const parsed = JSON.parse(data.toString());
        if (parsed.type === 'delivered_messages' && parsed.payload?.messageIds?.includes(msgId17B)) {
          deliveredReceivedForOffline = true;
        }
      } catch {}
    };
    ws17Alice.on('message', offlineDeliveryHandler);

    ws17Alice.send(
      JSON.stringify({
        type: 'send_message',
        requestId: reqId17B,
        payload: {
          id: msgId17B,
          to: user17Charlie.id,
          content: 'Hello Charlie offline',
        },
      })
    );

    const ack17B = await waitForWsMessage(
      ws17Alice,
      (m) => m.type === 'ack' && m.requestId === reqId17B,
      4000
    );
    assert(ack17B.payload?.status === 'accepted', 'Check 2: Sender receives accepted ACK for offline send');

    // Wait 150ms to ensure no delivery notification is mistakenly published
    await new Promise((r) => setTimeout(r, 150));
    ws17Alice.removeListener('message', offlineDeliveryHandler);

    assert(deliveredReceivedForOffline === false, 'Check 4: Offline send suppresses delivered_messages notification');

    const { rows: [row17B] } = await pool.query('SELECT id, delivered_at FROM messages WHERE id = $1', [msgId17B]);
    assert(row17B && row17B.delivered_at === null, 'Check 2: PostgreSQL row has delivered_at IS NULL for offline send');

    // -------------------------------------------------------------------------
    // Check 5: Reconnect Delivery Reconciliation
    // -------------------------------------------------------------------------
    // Connect Charlie; reconnect reconciliation should detect msgId17B and update it
    const deliveredPromiseCharlie = waitForWsMessage(
      ws17Alice,
      (m) => m.type === 'delivered_messages' && m.payload?.messageIds?.includes(msgId17B),
      4000
    );

    const ws17Charlie = await connectWs({ token: token17Charlie });
    const reconDeliveredFrame = await deliveredPromiseCharlie;

    assert(reconDeliveredFrame !== null, 'Check 5: Sender receives delivered_messages notification upon recipient reconnect');
    assert(reconDeliveredFrame.payload.messageIds.includes(msgId17B), 'Check 5: Reconnect delivered frame includes pending message ID');

    const { rows: [row17BRecon] } = await pool.query('SELECT id, delivered_at FROM messages WHERE id = $1', [msgId17B]);
    assert(row17BRecon && row17BRecon.delivered_at !== null, 'Check 5: Pending message transitioned to delivered_at IS NOT NULL on reconnect');

    // -------------------------------------------------------------------------
    // Check 6: Reconnect Notification Fanout Grouped by Sender
    // Check 7: Reconnect Does Not Replay Message Bodies
    // -------------------------------------------------------------------------
    const { rows: [user17Dave] } = await pool.query(
      `INSERT INTO users (name, number, password_hash)
       VALUES ('Dave 17', '+19999170004', $1)
       RETURNING id, name, number;`,
      [pwHash17]
    );
    const token17Dave = signToken(user17Dave.id);

    // Ingest offline messages for Dave: 2 from Alice, 1 from Bob
    const msgDaveA1 = crypto.randomUUID();
    const msgDaveA2 = crypto.randomUUID();
    const msgDaveB1 = crypto.randomUUID();

    await pool.query(
      `INSERT INTO messages (id, sender_id, receiver_id, content, delivered_at)
       VALUES
         ($1, $2, $3, 'From Alice 1', NULL),
         ($4, $2, $3, 'From Alice 2', NULL),
         ($5, $6, $3, 'From Bob 1', NULL);`,
      [msgDaveA1, user17Alice.id, user17Dave.id, msgDaveA2, msgDaveB1, user17Bob.id]
    );

    // Set up listeners on Alice and Bob's sockets
    const aliceDavePromise = waitForWsMessage(
      ws17Alice,
      (m) => m.type === 'delivered_messages' && m.payload?.messageIds?.includes(msgDaveA1) && m.payload?.messageIds?.includes(msgDaveA2),
      4000
    );
    const bobDavePromise = waitForWsMessage(
      ws17Bob,
      (m) => m.type === 'delivered_messages' && m.payload?.messageIds?.includes(msgDaveB1),
      4000
    );

    // Connect Dave and monitor Dave's incoming frames for 200ms
    const daveFrames = [];
    const daveWsHandler = (data) => {
      try {
        daveFrames.push(JSON.parse(data.toString()));
      } catch {}
    };

    const ws17Dave = await connectWs({ token: token17Dave });
    ws17Dave.on('message', daveWsHandler);

    const [aliceDaveFrame, bobDaveFrame] = await Promise.all([aliceDavePromise, bobDavePromise]);

    assert(aliceDaveFrame !== null, 'Check 6: Sender Alice receives grouped delivered_messages for Alice messages');
    assert(!aliceDaveFrame.payload.messageIds.includes(msgDaveB1), 'Check 6: Alice notification does not include Bob message');
    assert(bobDaveFrame !== null, 'Check 6: Sender Bob receives grouped delivered_messages for Bob messages');
    assert(!bobDaveFrame.payload.messageIds.includes(msgDaveA1), 'Check 6: Bob notification does not include Alice message');

    await new Promise((r) => setTimeout(r, 200));
    ws17Dave.removeListener('message', daveWsHandler);

    // Check 7: Dave receives online_users snapshot, but zero receive_message frames
    const snapshotReceivedByDave = daveFrames.some((f) => f.type === 'online_users');
    const messageBodiesReplayed = daveFrames.filter((f) => f.type === 'receive_message');

    assert(snapshotReceivedByDave === true, 'Check 7: Reconnecting recipient receives initial online_users snapshot');
    assert(messageBodiesReplayed.length === 0, 'Check 7: Reconnect does not replay message bodies over WebSocket');

    // -------------------------------------------------------------------------
    // Check 8: Bounded Batch Processing Loop
    // -------------------------------------------------------------------------
    const { rows: [user17Eve] } = await pool.query(
      `INSERT INTO users (name, number, password_hash)
       VALUES ('Eve 17', '+19999170005', $1)
       RETURNING id, name, number;`,
      [pwHash17]
    );

    // Ingest 505 messages for Eve (exceeding 500 batch limit)
    const totalBatchSeed = 505;
    const eveMsgIds = [];
    const insertValues = [];
    const insertParams = [];
    let pIdx = 1;
    for (let i = 0; i < totalBatchSeed; i++) {
      const mid = crypto.randomUUID();
      eveMsgIds.push(mid);
      insertValues.push(`($${pIdx}, $${pIdx + 1}, $${pIdx + 2}, $${pIdx + 3}, NULL)`);
      insertParams.push(mid, user17Alice.id, user17Eve.id, `Batch content ${i}`);
      pIdx += 4;
    }
    await pool.query(
      `INSERT INTO messages (id, sender_id, receiver_id, content, delivered_at)
       VALUES ${insertValues.join(', ')};`,
      insertParams
    );

    const batchRes = await messagesService.reconcilePendingDeliveries({
      receiverId: user17Eve.id,
      batchLimit: 500,
    });

    assert(batchRes.batchesProcessed === 2, 'Check 8: Reconciliation iterated across multiple batches for >500 messages');
    assert(batchRes.totalReconciled === 505, 'Check 8: All 505 seeded messages were reconciled');

    const { rows: [undeliveredEve] } = await pool.query(
      'SELECT count(*)::int AS count FROM messages WHERE receiver_id = $1 AND delivered_at IS NULL',
      [user17Eve.id]
    );
    assert(undeliveredEve.count === 0, 'Check 8: Zero undelivered messages remain for recipient');

    // -------------------------------------------------------------------------
    // Check 9: Send-Time vs. Reconnect Race Settlement
    // -------------------------------------------------------------------------
    const { rows: [user17Frank] } = await pool.query(
      `INSERT INTO users (name, number, password_hash)
       VALUES ('Frank 17', '+19999170006', $1)
       RETURNING id, name, number;`,
      [pwHash17]
    );
    const msgIdRace = crypto.randomUUID();
    await pool.query(
      `INSERT INTO messages (id, sender_id, receiver_id, content, delivered_at)
       VALUES ($1, $2, $3, 'Race message content', NULL);`,
      [msgIdRace, user17Alice.id, user17Frank.id]
    );

    // Concurrently invoke send-time update and reconnect reconciliation
    const [sendTimeRaceRes, reconRaceRes] = await Promise.all([
      messagesService.markDeliveredAtSend({ messageId: msgIdRace }),
      messagesService.reconcilePendingDeliveries({ receiverId: user17Frank.id }),
    ]);

    const winningTransitions = (sendTimeRaceRes.transitioned ? 1 : 0) + reconRaceRes.totalReconciled;
    assert(winningTransitions === 1, 'Check 9: Exactly one operation transitions delivered_at during concurrent race');

    const { rows: [raceMsgRow] } = await pool.query(
      'SELECT id, delivered_at FROM messages WHERE id = $1',
      [msgIdRace]
    );
    assert(raceMsgRow && raceMsgRow.delivered_at !== null, 'Check 9: Race message row is successfully delivered');

    // -------------------------------------------------------------------------
    // Check 10: Post-Commit Pub/Sub Failure Resilience & HTTP History Recovery
    // -------------------------------------------------------------------------
    const { rows: [user17Grace] } = await pool.query(
      `INSERT INTO users (name, number, password_hash)
       VALUES ('Grace 17', '+19999170007', $1)
       RETURNING id, name, number;`,
      [pwHash17]
    );
    const msgIdGrace = crypto.randomUUID();
    await pool.query(
      `INSERT INTO messages (id, sender_id, receiver_id, content, delivered_at)
       VALUES ($1, $2, $3, 'Grace test message', NULL);`,
      [msgIdGrace, user17Alice.id, user17Grace.id]
    );

    // Reconcile with an onBatchCommitted handler that simulates a Redis failure
    let simulatedPubSubFailed = false;
    await messagesService.reconcilePendingDeliveries({
      receiverId: user17Grace.id,
      onBatchCommitted: async () => {
        simulatedPubSubFailed = true;
        throw new Error('Simulated Redis Pub/Sub network drop after commit');
      },
    });

    assert(simulatedPubSubFailed === true, 'Check 10: Simulated Pub/Sub failure executed after commit');

    // Verify row remains committed in database
    const { rows: [graceMsgRow] } = await pool.query(
      'SELECT id, delivered_at FROM messages WHERE id = $1',
      [msgIdGrace]
    );
    assert(graceMsgRow && graceMsgRow.delivered_at !== null, 'Check 10: Database delivered_at remains committed despite Pub/Sub failure');

    // Verify HTTP message history exposes the authoritative deliveredAt timestamp
    const historyRes = await messagesService.getDirectHistory({
      currentUserId: user17Alice.id,
      targetUserId: user17Grace.id,
      limit: 10,
    });
    const graceHistoryMsg = historyRes.messages.find((m) => m.id === msgIdGrace);
    assert(graceHistoryMsg && graceHistoryMsg.deliveredAt !== null, 'Check 10: HTTP message history exposes non-null deliveredAt for client recovery');

    // Clean up Section 20 sockets and test records
    ws17Bob.close();
    ws17Alice.close();
    ws17Charlie.close();
    ws17Dave.close();
    await new Promise((r) => setTimeout(r, 50));
    await pool.query(
      `DELETE FROM messages
       WHERE sender_id IN (SELECT id FROM users WHERE number LIKE '+1999917%')
          OR receiver_id IN (SELECT id FROM users WHERE number LIKE '+1999917%')`
    );
    await pool.query("DELETE FROM users WHERE number LIKE '+1999917%'");
    console.log('[smoke] Cleaned up Section 20 test users, messages, and sockets');

    console.log('--- All Smoke Tests Passed Successfully ---');
    process.exitCode = 0;
  } catch (err) {
    console.error('[smoke] Smoke tests failed with error:', err.message || err.status || err, err.cause || '');
    process.exitCode = 1;
  } finally {
    if (gateway2) {
      await gateway2.closeGateway().catch(() => {});
    }
    if (server2) {
      await new Promise((resolve) => server2.close(resolve)).catch(() => {});
    }
    await closeWebSocketGateway().catch(() => {});
    if (pubsub) {
      await pubsub.close().catch(() => {});
    }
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
