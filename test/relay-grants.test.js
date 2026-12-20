// relay grant 回归：真实 Express + 真实 SQLite + 真实 QFLI session/JWT。
// 只把网关 userinfo / 账号注销 HTTP 换成替身；本地不执行测试，交给云端 CI。
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');

const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'qfli-relay-grants-'));
process.env.DB_DRIVER = 'sqlite';
process.env.QFLI_DATA_DIR = DATA_DIR;
process.env.QFLI_JWT_SECRET = 'test-jwt-secret-that-is-long-enough-123456';
process.env.PUBLIC_BASE_URL = 'https://qfli.example.test';
process.env.QFLI_RELAY_CLIENT_ID = 'relay-client';
process.env.QFLI_RELAY_CLIENT_SECRET = 'relay-secret';
process.env.QFLI_RELAY_ISSUER = 'https://qfli.example.test';
process.env.QFLI_RELAY_GRANT_RATE_LIMIT = '100';
process.env.QFLI_RELAY_INTROSPECT_RATE_LIMIT = '1000';
process.env.AZK_OAUTH2_BASE_URL = 'https://gateway.example.test';
process.env.AZK_OAUTH2_CLIENT_ID = 'qfli-client';
process.env.AZK_OAUTH2_CLIENT_SECRET = 'qfli-secret';

const db = require('../src/db');
const identity = require('../src/identity');
const deactivate = require('../src/deactivate');
const { signToken } = require('../src/util');
const grants = require('../src/relay-grants');
const express = require('express');
const relayRoutes = require('../src/routes/relay');
const { ApiError } = require('../src/gateway');

for (const layer of relayRoutes.stack) {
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
app.use('/api/relay', relayRoutes);
app.use((error, _req, res, _next) => {
  if (res.headersSent) { res.destroy(); return; }
  const status = error instanceof ApiError ? error.status : 500;
  if (error instanceof ApiError) {
    return res.status(status).json({ error: error.message, ...error.details });
  }
  res.status(status).json({ error: '服务器内部错误', message: error.message });
});

const ACCESS_CLAIMS = new Map();
const users = new Map();

function jsonResponse(body, status = 200) {
  return Response.json(body, { status });
}

const originalFetch = global.fetch;
global.fetch = async (url, options = {}) => {
  const pathname = new URL(String(url)).pathname;
  if (pathname === '/oauth2/userinfo') {
    const authorization = options.headers?.authorization || '';
    const token = authorization.startsWith('Bearer ') ? authorization.slice(7) : '';
    const claims = ACCESS_CLAIMS.get(token);
    if (!claims) return jsonResponse({ error: 'invalid_token' }, 401);
    return jsonResponse(claims);
  }
  if (pathname === '/oauth2/account/erase') return jsonResponse({ status: 'deleted' });
  throw new Error(`unexpected gateway call ${pathname}`);
};

async function createLogin({ id, sub, name, verified = true }) {
  await db.prepare('INSERT OR IGNORE INTO users (id, gateway_user_id) VALUES (?, ?)').run(id, sub);
  const claims = {
    sub,
    preferred_username: name.toLowerCase(),
    name,
    ...(verified ? { phone_number: '+8613800000000', phone_number_verified: true } : {}),
  };
  const accessToken = `access-${id}-${crypto.randomBytes(4).toString('hex')}`;
  ACCESS_CLAIMS.set(accessToken, claims);
  const session = await identity.createSession({
    access_token: accessToken,
    refresh_token: `refresh-${id}`,
    expires_in: 3600,
  }, claims);
  const token = signToken({ uid: id, sid: session.id });
  users.set(id, { id, sub, name, verified, token, sessionId: session.id });
  return { userId: id, token, sessionId: session.id, claims };
}

function basic(clientId = 'relay-client', clientSecret = 'relay-secret') {
  return `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString('base64')}`;
}

let server;

async function api(method, route, { token, basicAuth, body } = {}) {
  const payload = body === undefined ? undefined : JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port: server.address().port,
      path: route,
      method,
      headers: {
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(basicAuth ? { authorization: basicAuth } : {}),
        ...(payload === undefined ? {} : {
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(payload),
        }),
      },
    }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json;
        try { json = JSON.parse(text); } catch { json = undefined; }
        resolve({ status: res.statusCode, json, text, headers: res.headers });
      });
    });
    req.on('error', reject);
    req.end(payload);
  });
}

function mint(token, body = { audience: 'cloudterminal-relay', scope: 'relay.connect' }) {
  return api('POST', '/api/relay/grants', { token, body });
}

function introspect(grant, clientSecret = 'relay-secret') {
  return api('POST', '/api/relay/introspect', {
    basicAuth: basic('relay-client', clientSecret), body: { grant },
  });
}

test.before(async () => {
  await db.ready;
  await createLogin({ id: `user_${'a'.repeat(32)}`, sub: 'gateway-sub-alice', name: 'Alice' });
  await createLogin({ id: `user_${'b'.repeat(32)}`, sub: 'gateway-sub-bob', name: 'Bob', verified: false });
  await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
});

test.after(async () => {
  global.fetch = originalFetch;
  await new Promise((resolve) => { server.closeAllConnections?.(); server.close(resolve); });
  await db.close();
  fs.rmSync(DATA_DIR, { recursive: true, force: true });
});

test.beforeEach(() => {
  grants.resetLimits();
});

test('anonymous and unverified users cannot mint a grant', async () => {
  const anonymous = await mint(undefined);
  assert.equal(anonymous.status, 401);

  const bob = users.get(`user_${'b'.repeat(32)}`);
  const denied = await mint(bob.token);
  assert.equal(denied.status, 403);
  assert.equal(denied.json.errorKey, 'realname.required');
  assert.equal(await db.prepare('SELECT COUNT(*) AS n FROM relay_grants').get().then((row) => row.n), 0);
});

test('wrong audience or scope is rejected without issuing a grant', async () => {
  const alice = users.get(`user_${'a'.repeat(32)}`);
  const audience = await mint(alice.token, { audience: 'other-service', scope: 'relay.connect' });
  assert.equal(audience.status, 400);
  assert.equal(audience.json.errorKey, 'relay.audience_invalid');

  const scope = await mint(alice.token, { audience: 'cloudterminal-relay', scope: 'relay.admin' });
  assert.equal(scope.status, 400);
  assert.equal(scope.json.errorKey, 'relay.scope_invalid');
  assert.equal(await db.prepare('SELECT COUNT(*) AS n FROM relay_grants').get().then((row) => row.n), 0);
});

test('mints a 60-second hash-only grant bound to the verified gateway subject', async () => {
  const alice = users.get(`user_${'a'.repeat(32)}`);
  const before = Date.now();
  const reply = await mint(alice.token, {
    audience: 'cloudterminal-relay', scope: 'relay.connect',
    sub: 'attacker-sub', gateway_user_id: 'attacker-sub', name: 'Attacker',
  });
  assert.equal(reply.status, 200);
  assert.match(reply.json.grant, /^qrg_[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/);
  assert.equal(reply.json.audience, 'cloudterminal-relay');
  const expiresAt = Date.parse(reply.json.expires_at);
  assert.ok(expiresAt >= before + 59_000 && expiresAt <= before + 61_000);

  const row = await db.prepare('SELECT * FROM relay_grants WHERE grant_hash = ?')
    .get(crypto.createHash('sha256').update(reply.json.grant).digest('hex'));
  assert.ok(row);
  assert.equal(row.user_id, alice.id);
  assert.equal(row.session_id, alice.sessionId);
  assert.equal(row.issuer, 'https://qfli.example.test');
  assert.equal(row.audience, 'cloudterminal-relay');
  assert.equal(row.scope, 'relay.connect');
  assert.equal(row.name, 'Alice');
  assert.equal(row.used_at, null);
  assert.ok(!JSON.stringify(row).includes(reply.json.grant), 'grant plaintext must not be persisted');

  const inspected = await introspect(reply.json.grant);
  assert.equal(inspected.status, 200);
  assert.deepEqual(inspected.json, {
    active: true,
    iss: 'https://qfli.example.test',
    sub: 'gateway-sub-alice',
    aud: ['cloudterminal-relay'],
    scope: 'relay.connect',
    exp: Math.floor(expiresAt / 1000),
    name: 'Alice',
  });
});

test('a grant can be consumed exactly once and replay is inactive', async () => {
  const alice = users.get(`user_${'a'.repeat(32)}`);
  const minted = await mint(alice.token);
  assert.equal(minted.status, 200);

  const first = await introspect(minted.json.grant);
  assert.equal(first.status, 200);
  assert.equal(first.json.active, true);

  const replay = await introspect(minted.json.grant);
  assert.equal(replay.status, 200);
  assert.deepEqual(replay.json, { active: false });
});

test('concurrent introspection yields exactly one active result', async () => {
  const alice = users.get(`user_${'a'.repeat(32)}`);
  const minted = await mint(alice.token);
  assert.equal(minted.status, 200);

  const replies = await Promise.all(Array.from({ length: 8 }, () => introspect(minted.json.grant)));
  assert.equal(replies.filter((reply) => reply.json.active === true).length, 1);
  assert.equal(replies.filter((reply) => reply.json.active === false).length, 7);
});

test('expired, logged-out, and deactivated grants are inactive', async () => {
  const expiredLogin = await createLogin({
    id: `user_${'e'.repeat(32)}`, sub: 'gateway-sub-erin', name: 'Erin',
  });
  const expired = await mint(expiredLogin.token);
  await db.prepare('UPDATE relay_grants SET expires_at = ? WHERE grant_hash = ?')
    .run(Date.now() - 1, crypto.createHash('sha256').update(expired.json.grant).digest('hex'));
  assert.deepEqual((await introspect(expired.json.grant)).json, { active: false });

  const logout = await createLogin({
    id: `user_${'c'.repeat(32)}`, sub: 'gateway-sub-carol', name: 'Carol',
  });
  const loggedOut = await mint(logout.token);
  await db.prepare('DELETE FROM auth_sessions WHERE id = ?').run(logout.sessionId);
  assert.deepEqual((await introspect(loggedOut.json.grant)).json, { active: false });

  const leaving = await createLogin({
    id: `user_${'d'.repeat(32)}`, sub: 'gateway-sub-dave', name: 'Dave',
  });
  const deactivated = await mint(leaving.token);
  const userRow = await db.prepare('SELECT * FROM users WHERE id = ?').get(`user_${'d'.repeat(32)}`);
  await deactivate.deactivateUser(userRow);
  assert.deepEqual((await introspect(deactivated.json.grant)).json, { active: false });
});

test('wrong Basic credentials and missing configuration fail closed', async () => {
  const alice = users.get(`user_${'a'.repeat(32)}`);
  const minted = await mint(alice.token);
  assert.equal(minted.status, 200);

  const wrong = await introspect(minted.json.grant, 'wrong-secret');
  assert.equal(wrong.status, 401);
  assert.equal(wrong.json.errorKey, 'relay.client_auth_failed');
  assert.match(wrong.headers['www-authenticate'] || '', /Basic realm="qfli-relay"/);

  const previousId = process.env.QFLI_RELAY_CLIENT_ID;
  delete process.env.QFLI_RELAY_CLIENT_ID;
  try {
    const missing = await introspect('qrg_unknown');
    assert.equal(missing.status, 503);
    assert.match(missing.json.error, /QFLI_RELAY_CLIENT_ID/);
  } finally {
    process.env.QFLI_RELAY_CLIENT_ID = previousId;
  }
});

test('a MySQL FK race with logout maps to auth.session_expired 401', async () => {
  const login = await createLogin({
    id: `user_${'f'.repeat(32)}`, sub: 'gateway-sub-frank', name: 'Frank',
  });
  const originalTransaction = db.transaction;
  db.transaction = async (work) => work({
    prepare(sql) {
      if (/SELECT u\.id, u\.gateway_user_id, s\.expires_at/.test(sql)) {
        return {
          get: async () => ({ id: login.userId, gateway_user_id: login.claims.sub, expires_at: Date.now() + 3600_000 }),
        };
      }
      if (sql.includes('INSERT INTO relay_grants')) {
        return {
          run: async () => {
            // 模拟 SELECT 之后、INSERT 之前 logout 已提交：父会话消失，INSERT 抛 FK。
            await db.prepare('DELETE FROM auth_sessions WHERE id = ?').run(login.sessionId);
            const error = new Error('Cannot add or update a child row: a foreign key constraint fails');
            error.code = 'ER_NO_REFERENCED_ROW_2';
            error.errno = 1452;
            throw error;
          },
        };
      }
      throw new Error(`unexpected SQL in FK race fixture: ${sql}`);
    },
  });
  try {
    await assert.rejects(
      () => grants.mintGrant({
        userId: login.userId,
        sessionId: login.sessionId,
        gatewayUserId: login.claims.sub,
        issuer: 'https://qfli.example.test',
        name: 'Frank',
      }),
      (error) => error.status === 401 && error.details?.errorKey === 'auth.session_expired',
    );
  } finally {
    db.transaction = originalTransaction;
  }
});

test('mint rate limiting rejects excess requests', async () => {
  const alice = users.get(`user_${'a'.repeat(32)}`);
  process.env.QFLI_RELAY_GRANT_RATE_LIMIT = '1';
  try {
    grants.resetLimits();
    assert.equal((await mint(alice.token)).status, 200);
    const limited = await mint(alice.token);
    assert.equal(limited.status, 429);
    assert.equal(limited.json.errorKey, 'relay.rate_limited');
  } finally {
    process.env.QFLI_RELAY_GRANT_RATE_LIMIT = '100';
  }
});

test('grant plaintext and relay client secret never appear in logs', async () => {
  const alice = users.get(`user_${'a'.repeat(32)}`);
  const lines = [];
  const originalLog = console.log;
  const originalError = console.error;
  console.log = (line) => lines.push(String(line));
  console.error = (line) => lines.push(String(line));
  try {
    const minted = await mint(alice.token);
    assert.equal(minted.status, 200);
    const inspected = await introspect(minted.json.grant);
    assert.equal(inspected.json.active, true);
  } finally {
    console.log = originalLog;
    console.error = originalError;
  }
  const output = lines.join('\n');
  assert.ok(!output.includes('relay-secret'));
  assert.ok(!output.includes('qrg_'));
});
