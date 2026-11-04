import http from 'http';

// Ensure test environment before importing app
process.env.NODE_ENV = 'test';
process.env.PORT = process.env.PORT || '3099';

const { app } = await import('../src/app.js');
const { pool } = await import('../src/config/db.js');
const { redis } = await import('../src/config/redis.js');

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
    // 1. Health Liveness Probe
    const live = await fetchJson('/health/live');
    assert(live.status === 200, 'GET /health/live returns HTTP 200');
    assert(live.data.status === 'ok', 'GET /health/live reports status: ok');

    // 2. Health Readiness Probe
    const ready = await fetchJson('/health/ready');
    assert(ready.status === 200, 'GET /health/ready returns HTTP 200');
    assert(ready.data.status === 'ready', 'GET /health/ready reports status: ready');

    // 3. OpenAPI Documentation Reachability
    const docs = await fetchJson('/api/docs/');
    assert(docs.status === 200, 'GET /api/docs/ returns HTTP 200 (Swagger UI reachable)');

    // 4. Origin Middleware Validation (State-changing requests)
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

    // 5. Rate Limiter Positive Threshold Verification
    // Test endpoint has maxRequests: 3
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
