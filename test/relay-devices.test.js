// Multi-device Relay registry & non-destructive status integration tests.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');

const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'qfli-relay-devices-'));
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

const originalFetch = global.fetch;
global.fetch = async (url, options = {}) => {
  const pathname = new URL(String(url)).pathname;
  if (pathname === '/oauth2/userinfo') {
    const authorization = options.headers?.authorization || '';
    const token = authorization.startsWith('Bearer ') ? authorization.slice(7) : '';
    const claims = ACCESS_CLAIMS.get(token);
    if (!claims) return Response.json({ error: 'invalid_token' }, { status: 401 });
    return Response.json(claims);
  }
  if (pathname === '/oauth2/account/erase') return Response.json({ status: 'deleted' });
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
  return { userId: id, token, sessionId: session.id };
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

test.before(async () => {
  await db.ready;
  await createLogin({ id: `user_${'a'.repeat(32)}`, sub: 'gw-dev-alice', name: 'Alice' });
  await createLogin({ id: `user_${'b'.repeat(32)}`, sub: 'gw-dev-bob', name: 'Bob' });
  await createLogin({ id: `user_${'c'.repeat(32)}`, sub: 'gw-dev-carol', name: 'Carol', verified: false });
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

test('multi-device CRUD endpoints require auth and isolate devices per user', async () => {
  const alice = users.get(`user_${'a'.repeat(32)}`);
  const bob = users.get(`user_${'b'.repeat(32)}`);

  assert.equal((await api('GET', '/api/relay/devices')).status, 401);
  assert.equal((await api('POST', '/api/relay/devices', { body: { label: 'Anon' } })).status, 401);

  const created = await api('POST', '/api/relay/devices', {
    token: alice.token,
    body: {
      deviceId: 'agent-mac-01',
      label: 'Office MacBook',
      host: 'macbook.local',
      hostName: 'Alice-MBP',
      platform: 'darwin',
      os: 'macOS',
      osVersion: '15.2',
      relayUrl: 'wss://relay.example.test/ws',
      reachability: 'online',
      capabilities: ['pty', 'fs', 'git'],
      preferredProjects: ['proj_111', 'proj_222'],
      metadata: { region: 'cn-east', note: 'primary desktop' },
      lastSeenAt: '2026-12-31T08:00:00.000Z',
    },
  });
  assert.equal(created.status, 201);
  assert.equal(created.json.device.deviceId, 'agent-mac-01');
  assert.equal(created.json.device.label, 'Office MacBook');
  assert.equal(created.json.device.platform, 'darwin');
  assert.equal(created.json.device.os, 'macOS');
  assert.equal(created.json.device.reachability, 'online');
  assert.deepEqual(created.json.device.preferredProjects, ['proj_111', 'proj_222']);
  assert.deepEqual(created.json.device.metadata, { region: 'cn-east', note: 'primary desktop' });

  // Alice sees her device in list and detail.
  const aliceList = await api('GET', '/api/relay/devices', { token: alice.token });
  assert.equal(aliceList.status, 200);
  assert.equal(aliceList.json.items.length, 1);
  assert.equal(aliceList.json.items[0].deviceId, 'agent-mac-01');

  const aliceGet = await api('GET', '/api/relay/devices/agent-mac-01', { token: alice.token });
  assert.equal(aliceGet.status, 200);
  assert.equal(aliceGet.json.device.label, 'Office MacBook');

  // Bob cannot list, read, patch, or delete Alice's device.
  const bobList = await api('GET', '/api/relay/devices', { token: bob.token });
  assert.equal(bobList.status, 200);
  assert.deepEqual(bobList.json.items, []);

  assert.equal((await api('GET', '/api/relay/devices/agent-mac-01', { token: bob.token })).status, 404);
  assert.equal(
    (await api('PATCH', '/api/relay/devices/agent-mac-01', { token: bob.token, body: { label: 'Hijacked' } })).status,
    404,
  );
  assert.equal((await api('DELETE', '/api/relay/devices/agent-mac-01', { token: bob.token })).status, 404);

  // Alice patches her device metadata and project bindings.
  const patched = await api('PATCH', '/api/relay/devices/agent-mac-01', {
    token: alice.token,
    body: {
      label: 'Studio MacBook Pro',
      reachability: 'offline',
      preferredProjects: ['proj_111'],
    },
  });
  assert.equal(patched.status, 200);
  assert.equal(patched.json.device.label, 'Studio MacBook Pro');
  assert.equal(patched.json.device.reachability, 'offline');
  assert.equal(patched.json.device.host, 'macbook.local');
  assert.deepEqual(patched.json.device.preferredProjects, ['proj_111']);

  // Upsert with existing deviceId returns 200 and updates in place.
  const upserted = await api('POST', '/api/relay/devices', {
    token: alice.token,
    body: { deviceId: 'agent-mac-01', reachability: 'online' },
  });
  assert.equal(upserted.status, 200);
  assert.equal(upserted.json.device.reachability, 'online');
  assert.equal(upserted.json.device.label, 'Studio MacBook Pro');

  // Alice deletes her device.
  const deleted = await api('DELETE', '/api/relay/devices/agent-mac-01', { token: alice.token });
  assert.equal(deleted.status, 200);
  assert.deepEqual(deleted.json, { ok: true, deviceId: 'agent-mac-01' });
  assert.equal((await api('GET', '/api/relay/devices/agent-mac-01', { token: alice.token })).status, 404);
});

test('raw pairing secrets and raw relay grant tokens are never persisted, returned, or logged', async () => {
  const alice = users.get(`user_${'a'.repeat(32)}`);
  const fakeSecret = 'super-sensitive-pairing-secret-xyz';
  const fakeGrant = `qrg_${'A'.repeat(42)}A`;

  const lines = [];
  const originalLog = console.log;
  const originalError = console.error;
  console.log = (line) => lines.push(String(line));
  console.error = (line) => lines.push(String(line));
  let res;
  try {
    res = await api('POST', '/api/relay/devices', {
      token: alice.token,
      body: {
        deviceId: 'agent-win-01',
        label: 'Windows Rig',
        platform: 'win32',
        os: 'Windows',
        secret: fakeSecret,
        pairingSecret: fakeSecret,
        grant: fakeGrant,
        token: 'bearer-should-not-store',
        metadata: {
          tag: 'home-pc',
          secret: fakeSecret,
          pairingSecret: fakeSecret,
          rawGrant: fakeGrant,
          nested: { apiToken: 'nope', okKey: 'safe-value' },
        },
      },
    });
  } finally {
    console.log = originalLog;
    console.error = originalError;
  }

  assert.equal(res.status, 201);
  assert.equal(res.json.device.secret, undefined);
  assert.equal(res.json.device.pairingSecret, undefined);
  assert.equal(res.json.device.grant, undefined);
  assert.deepEqual(res.json.device.metadata, {
    tag: 'home-pc',
    nested: { okKey: 'safe-value' },
  });
  assert.ok(!res.text.includes(fakeSecret));
  assert.ok(!res.text.includes(fakeGrant));

  const row = await db.prepare('SELECT * FROM relay_devices WHERE user_id = ? AND device_id = ?')
    .get(alice.id, 'agent-win-01');
  assert.ok(row);
  const serializedRow = JSON.stringify(row);
  assert.ok(!serializedRow.includes(fakeSecret));
  assert.ok(!serializedRow.includes(fakeGrant));
  assert.ok(!serializedRow.includes('bearer-should-not-store'));

  const logOutput = lines.join('\n');
  assert.ok(!logOutput.includes(fakeSecret));
  assert.ok(!logOutput.includes(fakeGrant));

  // Relay URLs with embedded credentials or query strings are rejected.
  const badUrl = await api('POST', '/api/relay/devices', {
    token: alice.token,
    body: {
      deviceId: 'agent-bad-url',
      relayUrl: 'wss://user:pass@relay.example.test/ws?secret=123',
    },
  });
  assert.equal(badUrl.status, 400);
  assert.equal(badUrl.json.errorKey, 'relay.device_secret_forbidden');

  await api('DELETE', '/api/relay/devices/agent-win-01', { token: alice.token });
});

test('GET /api/relay/status checks readiness and active grants non-destructively', async () => {
  const alice = users.get(`user_${'a'.repeat(32)}`);
  const carol = users.get(`user_${'c'.repeat(32)}`);

  assert.equal((await api('GET', '/api/relay/status')).status, 401);

  await api('POST', '/api/relay/devices', {
    token: alice.token,
    body: { deviceId: 'dev-online', label: 'Linux Box', platform: 'linux', reachability: 'online' },
  });
  await api('POST', '/api/relay/devices', {
    token: alice.token,
    body: { deviceId: 'dev-offline', label: 'Old Laptop', platform: 'win32', reachability: 'offline' },
  });

  // Mint a single-use grant for Alice.
  const minted = await api('POST', '/api/relay/grants', {
    token: alice.token,
    body: { audience: 'cloudterminal-relay', scope: 'relay.connect' },
  });
  assert.equal(minted.status, 200);

  // Call GET /api/relay/status twice: must report active grant and never consume it.
  for (let i = 0; i < 2; i += 1) {
    const status = await api('GET', '/api/relay/status', { token: alice.token });
    assert.equal(status.status, 200);
    assert.equal(status.json.ready, true);
    assert.equal(status.json.configured, true);
    assert.equal(status.json.canMintGrant, true);
    assert.equal(status.json.issuer, 'https://qfli.example.test');
    assert.equal(status.json.audience, 'cloudterminal-relay');
    assert.equal(status.json.scope, 'relay.connect');
    assert.equal(status.json.grant.hasActiveGrant, true);
    assert.equal(status.json.grant.activeCount, 1);
    assert.ok(status.json.grant.latestExpiresAt);
    assert.equal(status.json.devices.total, 2);
    assert.equal(status.json.devices.online, 1);
    assert.ok(!status.text.includes(minted.json.grant));
    assert.ok(!status.text.includes('relay-secret'));
  }

  // Single-use /api/relay/introspect still succeeds because /status was non-destructive.
  const introspected = await api('POST', '/api/relay/introspect', {
    basicAuth: basic(),
    body: { grant: minted.json.grant },
  });
  assert.equal(introspected.status, 200);
  assert.equal(introspected.json.active, true);
  assert.equal(introspected.json.sub, 'gw-dev-alice');

  // After consumption, /status reflects activeCount === 0.
  const afterUse = await api('GET', '/api/relay/status', { token: alice.token });
  assert.equal(afterUse.status, 200);
  assert.equal(afterUse.json.grant.hasActiveGrant, false);
  assert.equal(afterUse.json.grant.activeCount, 0);

  // Unverified user sees configured: true, canMintGrant: false, ready: false without 503.
  const carolStatus = await api('GET', '/api/relay/status', { token: carol.token });
  assert.equal(carolStatus.status, 200);
  assert.equal(carolStatus.json.configured, true);
  assert.equal(carolStatus.json.canMintGrant, false);
  assert.equal(carolStatus.json.ready, false);

  // When Relay env vars are absent, /status returns 200 with configured: false, ready: false.
  const prevSecret = process.env.QFLI_RELAY_CLIENT_SECRET;
  delete process.env.QFLI_RELAY_CLIENT_SECRET;
  try {
    const unconfigured = await api('GET', '/api/relay/status', { token: alice.token });
    assert.equal(unconfigured.status, 200);
    assert.equal(unconfigured.json.configured, false);
    assert.equal(unconfigured.json.ready, false);
    assert.equal(unconfigured.json.issuer, null);
  } finally {
    process.env.QFLI_RELAY_CLIENT_SECRET = prevSecret;
  }
});

test('deactivating a user removes registered relay devices', async () => {
  const leaving = await createLogin({
    id: `user_${'d'.repeat(32)}`,
    sub: 'gw-dev-dave',
    name: 'Dave',
  });
  const created = await api('POST', '/api/relay/devices', {
    token: leaving.token,
    body: { deviceId: 'dave-pc', label: 'Dave PC', reachability: 'online' },
  });
  assert.equal(created.status, 201);

  const userRow = await db.prepare('SELECT * FROM users WHERE id = ?').get(leaving.userId);
  await deactivate.deactivateUser(userRow);

  const remaining = await db.prepare('SELECT * FROM relay_devices WHERE user_id = ?').all(leaving.userId);
  assert.equal(remaining.length, 0);
});
