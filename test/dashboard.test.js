// Sync Dashboard & Admin Console tests: static asset serving, auth/admin gating,
// optional quota service disabled-by-default and mocked upstream pass-through.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');

const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'qfli-dashboard-test-'));
process.env.DB_DRIVER = 'sqlite';
process.env.QFLI_DATA_DIR = DATA_DIR;
process.env.QFLI_JWT_SECRET = 'test-dashboard-jwt-secret-long-enough-123456';
process.env.PUBLIC_BASE_URL = 'https://qfli.example.test';
process.env.AZK_OAUTH2_BASE_URL = 'https://gateway.example.test';
process.env.AZK_OAUTH2_CLIENT_ID = 'qfli-client';
process.env.AZK_OAUTH2_CLIENT_SECRET = 'qfli-secret';
delete process.env.QFLI_QUOTA_SERVICE_URL;
delete process.env.QFLI_QUOTA_SERVICE_TOKEN;

const express = require('express');
const db = require('../src/db');
const identity = require('../src/identity');
const { signToken } = require('../src/util');
const { ApiError } = require('../src/gateway');
const dashboardRoutes = require('../src/routes/dashboard');

for (const layer of dashboardRoutes.stack) {
  for (const handler of layer.route ? layer.route.stack : [layer]) {
    const original = handler.handle;
    if (original.length === 4) continue;
    handler.handle = (req, res, next) => {
      try { Promise.resolve(original(req, res, next)).catch(next); } catch (error) { next(error); }
    };
  }
}

const app = express();
app.use(express.json());
app.use('/api/dashboard', dashboardRoutes);

const dashboardDir = path.join(__dirname, '..', 'public', 'dashboard');
app.use('/dashboard', express.static(dashboardDir));
app.get('/dashboard/*', (_req, res) => {
  res.sendFile(path.join(dashboardDir, 'index.html'));
});

app.use((error, _req, res, _next) => {
  if (res.headersSent) { res.destroy(); return; }
  const status = error instanceof ApiError ? error.status : 500;
  if (error instanceof ApiError) {
    return res.status(status).json({ error: error.message, ...error.details });
  }
  res.status(status).json({ error: '服务器内部错误' });
});

const ACCESS_CLAIMS = new Map();
const quotaMockState = {
  calls: [],
  accountResponse: { status: 200, body: { usageRatio: 0.25, blocks: [{ label: 'Workspace Storage', value: '64 MiB / 256 MiB' }] } },
  siteResponse: { status: 200, body: { activeAccounts: 12, blocks: [{ label: 'Site Quota Health', value: 'Nominal' }] } },
};

const originalFetch = global.fetch;
global.fetch = async (url, options = {}) => {
  const parsed = new URL(String(url));
  if (parsed.origin === 'https://gateway.example.test' && parsed.pathname === '/oauth2/userinfo') {
    const auth = options.headers?.authorization || '';
    const token = auth.startsWith('Bearer ') ? auth.slice(7) : '';
    const claims = ACCESS_CLAIMS.get(token);
    if (!claims) return Response.json({ error: 'invalid_token' }, { status: 401 });
    return Response.json(claims);
  }
  if (parsed.origin === 'https://quota.example.test') {
    quotaMockState.calls.push({
      pathname: parsed.pathname,
      search: parsed.search,
      authorization: options.headers?.authorization || null,
    });
    const spec = parsed.pathname === '/api/quota/site-summary'
      ? quotaMockState.siteResponse
      : quotaMockState.accountResponse;
    if (spec.throwError) throw new Error('upstream_connection_refused');
    return Response.json(spec.body, { status: spec.status });
  }
  return originalFetch(url, options);
};

async function createUserLogin({ id, sub, username, isAdmin = false }) {
  await db.prepare('INSERT OR IGNORE INTO users (id, gateway_user_id) VALUES (?, ?)').run(id, sub);
  const claims = {
    sub,
    preferred_username: username,
    name: username,
    isAdmin,
    role: isAdmin ? 'admin' : 'user',
    phone_number: '+8613800000000',
    phone_number_verified: true,
  };
  const accessToken = `access-${id}-${crypto.randomBytes(4).toString('hex')}`;
  ACCESS_CLAIMS.set(accessToken, claims);
  const session = await identity.createSession({
    access_token: accessToken,
    refresh_token: `refresh-${id}`,
    expires_in: 3600,
  }, claims);
  const token = signToken({ uid: id, sid: session.id });
  return { userId: id, token, sessionId: session.id };
}

let server;
let regularUser;
let adminUser;

function request(method, route, { token } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port: server.address().port,
      path: route,
      method,
      headers: {
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
    }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch {}
        resolve({ status: res.statusCode, headers: res.headers, text, json });
      });
    });
    req.on('error', reject);
    req.end();
  });
}

test.before(async () => {
  await db.ready;
  regularUser = await createUserLogin({
    id: `user_${'1'.repeat(32)}`,
    sub: 'gw-regular-user',
    username: 'regular_dev',
    isAdmin: false,
  });
  adminUser = await createUserLogin({
    id: `user_${'2'.repeat(32)}`,
    sub: 'gw-admin-user',
    username: 'site_admin',
    isAdmin: true,
  });
  server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
});

test.after(async () => {
  global.fetch = originalFetch;
  delete process.env.QFLI_QUOTA_SERVICE_URL;
  delete process.env.QFLI_QUOTA_SERVICE_TOKEN;
  if (server) await new Promise((resolve) => server.close(resolve));
  try { db.close(); } catch {}
  fs.rmSync(DATA_DIR, { recursive: true, force: true });
});

test('GET /dashboard and SPA sub-routes serve the static web console HTML and vendored @azurekiln/webui assets', async () => {
  const rootRes = await request('GET', '/dashboard/');
  assert.equal(rootRes.status, 200);
  assert.match(rootRes.headers['content-type'] || '', /text\/html/i);
  assert.match(rootRes.text, /Sync Dashboard/i);
  assert.match(rootRes.text, /data-theme="light"/);
  assert.match(rootRes.text, /\/dashboard\/vendor\/azurekiln-webui\.layered\.css/);
  assert.match(rootRes.text, /\/dashboard\/vendor\/azurekiln-webui-console\.layered\.css/);
  assert.match(rootRes.text, /\/dashboard\/vendor\/azurekiln-webui-icons\.layered\.css/);
  assert.match(rootRes.text, /\/dashboard\/app\.js/);
  assert.doesNotMatch(rootRes.text, /https?:\/\//i, 'dashboard HTML must have zero external CDN dependencies');

  const subRes = await request('GET', '/dashboard/projects/demo');
  assert.equal(subRes.status, 200);
  assert.match(subRes.headers['content-type'] || '', /text\/html/i);

  for (const asset of [
    '/dashboard/vendor/azurekiln-webui.layered.css',
    '/dashboard/vendor/azurekiln-webui-console.layered.css',
    '/dashboard/vendor/azurekiln-webui-icons.layered.css',
    '/dashboard/styles.css',
  ]) {
    const cssRes = await request('GET', asset);
    assert.equal(cssRes.status, 200, `${asset} must return 200`);
    assert.match(cssRes.headers['content-type'] || '', /text\/css/i);
  }

  const jsRes = await request('GET', '/dashboard/app.js');
  assert.equal(jsRes.status, 200);
  assert.match(jsRes.headers['content-type'] || '', /javascript/i);
});

test('server and container configs default to listening port 12519', () => {
  const rootDir = path.join(__dirname, '..');
  const serverSource = fs.readFileSync(path.join(rootDir, 'src', 'server.js'), 'utf8');
  const dockerfile = fs.readFileSync(path.join(rootDir, 'Dockerfile'), 'utf8');
  const compose = fs.readFileSync(path.join(rootDir, 'docker-compose.yaml'), 'utf8');

  assert.match(serverSource, /Number\(process\.env\.PORT\)\s*\|\|\s*12519/);
  assert.match(dockerfile, /PORT=12519/);
  assert.match(dockerfile, /EXPOSE 12519/);
  assert.match(dockerfile, /process\.env\.PORT\|\|12519/);
  assert.match(compose, /PORT:\s*"\$\{PORT:-12519\}"/);
  assert.match(compose, /process\.env\.PORT\|\|12519/);
});

test('dashboard API endpoints require authentication (401 when unauthenticated)', async () => {
  const accountRes = await request('GET', '/api/dashboard/account-summary');
  assert.equal(accountRes.status, 401);

  const adminRes = await request('GET', '/api/dashboard/admin/overview');
  assert.equal(adminRes.status, 401);
});

test('admin overview endpoint rejects non-admin users with 403', async () => {
  const res = await request('GET', '/api/dashboard/admin/overview', { token: regularUser.token });
  assert.equal(res.status, 403);
  assert.equal(res.json?.errorKey, 'admin.required');
});

test('account summary and admin overview return neutral unconfigured quota state by default', async () => {
  delete process.env.QFLI_QUOTA_SERVICE_URL;
  delete process.env.QFLI_QUOTA_SERVICE_TOKEN;

  const accountRes = await request('GET', '/api/dashboard/account-summary', { token: regularUser.token });
  assert.equal(accountRes.status, 200);
  assert.equal(accountRes.json.user.username, 'regular_dev');
  assert.equal(accountRes.json.user.isAdmin, false);
  assert.equal(accountRes.json.storage.projects, 0);
  assert.deepEqual(accountRes.json.quota, { configured: false, status: 'not_configured' });

  const adminRes = await request('GET', '/api/dashboard/admin/overview', { token: adminUser.token });
  assert.equal(adminRes.status, 200);
  assert.equal(adminRes.json.runtime.ok, true);
  assert.equal(adminRes.json.runtime.dbDriver, 'sqlite');
  assert.ok(adminRes.json.counts.users >= 2);
  assert.equal(adminRes.json.relay.available, true);
  assert.equal(adminRes.json.audit.available, true);
  assert.deepEqual(adminRes.json.quotaService, { configured: false, status: 'not_configured' });
});

test('optional quota service passes through mocked upstream payloads and degrades gracefully on failure', async () => {
  process.env.QFLI_QUOTA_SERVICE_URL = 'https://quota.example.test';
  process.env.QFLI_QUOTA_SERVICE_TOKEN = 'quota-read-token';
  quotaMockState.calls.length = 0;

  try {
    const accountRes = await request('GET', '/api/dashboard/account-summary', { token: regularUser.token });
    assert.equal(accountRes.status, 200);
    assert.equal(accountRes.json.quota.configured, true);
    assert.equal(accountRes.json.quota.status, 'ok');
    assert.equal(accountRes.json.quota.summary.usageRatio, 0.25);

    const adminRes = await request('GET', '/api/dashboard/admin/overview', { token: adminUser.token });
    assert.equal(adminRes.status, 200);
    assert.equal(adminRes.json.quotaService.configured, true);
    assert.equal(adminRes.json.quotaService.status, 'ok');
    assert.equal(adminRes.json.quotaService.summary.activeAccounts, 12);

    assert.equal(quotaMockState.calls.length, 2);
    assert.equal(quotaMockState.calls[0].pathname, '/api/quota/account-summary');
    assert.equal(quotaMockState.calls[0].authorization, 'Bearer quota-read-token');
    assert.equal(quotaMockState.calls[1].pathname, '/api/quota/site-summary');
    assert.equal(quotaMockState.calls[1].authorization, 'Bearer quota-read-token');

    // Upstream failure should degrade gracefully without breaking the endpoint.
    quotaMockState.accountResponse = { status: 503, body: { error: 'unavailable' } };
    quotaMockState.siteResponse = { throwError: true };

    const degradedAccount = await request('GET', '/api/dashboard/account-summary', { token: regularUser.token });
    assert.equal(degradedAccount.status, 200);
    assert.equal(degradedAccount.json.quota.configured, true);
    assert.equal(degradedAccount.json.quota.status, 'unavailable');
    assert.equal(degradedAccount.json.quota.httpStatus, 503);

    const degradedAdmin = await request('GET', '/api/dashboard/admin/overview', { token: adminUser.token });
    assert.equal(degradedAdmin.status, 200);
    assert.equal(degradedAdmin.json.quotaService.configured, true);
    assert.equal(degradedAdmin.json.quotaService.status, 'unavailable');
  } finally {
    delete process.env.QFLI_QUOTA_SERVICE_URL;
    delete process.env.QFLI_QUOTA_SERVICE_TOKEN;
  }
});
