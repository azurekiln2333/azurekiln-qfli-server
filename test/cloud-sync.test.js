// Cloud sync SHA-256, monotonic revision & optimistic concurrency integration tests.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');

const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'qfli-cloud-sync-'));
process.env.DB_DRIVER = 'sqlite';
process.env.QFLI_DATA_DIR = DATA_DIR;
process.env.QFLI_JWT_SECRET = 'test-jwt-secret-that-is-long-enough-123456';
process.env.PUBLIC_BASE_URL = 'https://qfli.example.test';
process.env.AZK_OAUTH2_BASE_URL = 'https://gateway.example.test';
process.env.AZK_OAUTH2_CLIENT_ID = 'qfli-client';
process.env.AZK_OAUTH2_CLIENT_SECRET = 'qfli-secret';

const db = require('../src/db');
const identity = require('../src/identity');
const { signToken } = require('../src/util');
const storage = require('../src/cloud-storage');
const express = require('express');
const cloudRoutes = require('../src/routes/cloud');
const { ApiError } = require('../src/gateway');

for (const layer of cloudRoutes.stack) {
  for (const handler of layer.route ? layer.route.stack : [layer]) {
    const original = handler.handle;
    if (original.length === 4) continue;
    handler.handle = (req, res, next) => {
      try { Promise.resolve(original(req, res, next)).catch(next); } catch (error) { next(error); }
    };
  }
}

const app = express();
app.use(express.json({ limit: '1mb' }));
app.use('/api', cloudRoutes);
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
  throw new Error(`unexpected gateway call ${pathname}`);
};

async function createLogin({ id, sub, name }) {
  await db.prepare('INSERT OR IGNORE INTO users (id, gateway_user_id) VALUES (?, ?)').run(id, sub);
  const claims = {
    sub,
    preferred_username: name.toLowerCase(),
    name,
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
  users.set(id, { id, sub, name, token, sessionId: session.id });
  return { userId: id, token, sessionId: session.id };
}

function b64(text) {
  return Buffer.from(text, 'utf8').toString('base64');
}

function sha256(text) {
  return crypto.createHash('sha256').update(Buffer.from(text, 'utf8')).digest('hex');
}

let server;

async function api(method, route, { token, body, headers = {} } = {}) {
  const payload = body === undefined ? undefined : JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port: server.address().port,
      path: route,
      method,
      headers: {
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(payload === undefined ? {} : {
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(payload),
        }),
        ...headers,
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
  await createLogin({ id: `user_${'1'.repeat(32)}`, sub: 'gw-cloud-alice', name: 'Alice' });
  await createLogin({ id: `user_${'2'.repeat(32)}`, sub: 'gw-cloud-bob', name: 'Bob' });
  await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
});

test.after(async () => {
  global.fetch = originalFetch;
  await new Promise((resolve) => { server.closeAllConnections?.(); server.close(resolve); });
  await db.close();
  fs.rmSync(DATA_DIR, { recursive: true, force: true });
});

test('cloud-storage helpers compute lowercase sha256 and parse preconditions', () => {
  const digest = storage.sha256Buffer(Buffer.from('hello world', 'utf8'));
  assert.equal(digest, sha256('hello world'));
  assert.match(digest, /^[0-9a-f]{64}$/);

  assert.deepEqual(storage.normalizeExpectedSha256(undefined), { specified: false, absent: false, sha256: null });
  assert.deepEqual(storage.normalizeExpectedSha256(null), { specified: true, absent: true, sha256: null });
  assert.deepEqual(storage.normalizeExpectedSha256(digest.toUpperCase()), {
    specified: true,
    absent: false,
    sha256: digest,
  });
  assert.throws(() => storage.normalizeExpectedSha256('not-a-sha256'), (err) => err.status === 400);

  assert.deepEqual(storage.parseIfMatch(`"${digest.toUpperCase()}"`), {
    wildcard: false,
    sha256List: [digest],
    revisionList: [],
  });
  assert.deepEqual(storage.parseIfMatch('W/"rev:12"'), {
    wildcard: false,
    sha256List: [],
    revisionList: [12],
  });
  assert.deepEqual(storage.parseIfMatch('*'), { wildcard: true, sha256List: [], revisionList: [] });
});

test('GET /files and POST /sync return lowercase sha256 and monotonic project revision', async () => {
  const alice = users.get(`user_${'1'.repeat(32)}`);
  const created = await api('POST', '/api/cloud/projects', {
    token: alice.token,
    body: { name: 'demo-sync' },
  });
  assert.equal(created.status, 201);
  assert.equal(created.json.revision, 0);
  const projectId = created.json.id;

  const initialList = await api('GET', `/api/cloud/projects/${projectId}/files`, { token: alice.token });
  assert.equal(initialList.status, 200);
  assert.deepEqual(initialList.json, { files: [], revision: 0 });

  const put1 = await api('PUT', `/api/cloud/projects/${projectId}/file`, {
    token: alice.token,
    body: { path: 'src/main.py', content: b64('print("v1")\n') },
  });
  assert.equal(put1.status, 200);
  assert.equal(put1.json.sha256, sha256('print("v1")\n'));
  assert.equal(put1.json.revision, 1);

  const sync1 = await api('POST', `/api/cloud/projects/${projectId}/sync`, {
    token: alice.token,
    body: {
      baseRevision: 1,
      files: [
        { path: 'README.md', content: b64('# Demo\n'), expectedSha256: null },
        { path: 'src/main.py', content: b64('print("v2")\n'), expectedSha256: sha256('print("v1")\n') },
      ],
      deletes: [],
    },
  });
  assert.equal(sync1.status, 200);
  assert.equal(sync1.json.revision, 2);
  assert.equal(sync1.json.applied.length, 2);
  assert.equal(sync1.json.applied[0].path, 'README.md');
  assert.equal(sync1.json.applied[0].sha256, sha256('# Demo\n'));
  assert.equal(sync1.json.applied[1].path, 'src/main.py');
  assert.equal(sync1.json.applied[1].sha256, sha256('print("v2")\n'));

  const listed = await api('GET', `/api/cloud/projects/${projectId}/files`, { token: alice.token });
  assert.equal(listed.status, 200);
  assert.equal(listed.json.revision, 2);
  assert.equal(listed.json.files.length, 2);
  assert.equal(listed.json.files[0].path, 'README.md');
  assert.equal(listed.json.files[0].sha256, sha256('# Demo\n'));
  assert.equal(listed.json.files[1].path, 'src/main.py');
  assert.equal(listed.json.files[1].sha256, sha256('print("v2")\n'));

  // Empty sync does not spuriously bump revision.
  const noopSync = await api('POST', `/api/cloud/projects/${projectId}/sync`, {
    token: alice.token,
    body: { files: [], deletes: [], baseRevision: 2 },
  });
  assert.equal(noopSync.status, 200);
  assert.equal(noopSync.json.revision, 2);
  assert.deepEqual(noopSync.json.applied, []);

  // Delete advances revision monotonically.
  const syncDelete = await api('POST', `/api/cloud/projects/${projectId}/sync`, {
    token: alice.token,
    body: {
      baseRevision: 2,
      files: [],
      deletes: [{ path: 'README.md', expectedSha256: sha256('# Demo\n') }],
    },
  });
  assert.equal(syncDelete.status, 200);
  assert.equal(syncDelete.json.revision, 3);
  assert.deepEqual(syncDelete.json.applied, [{ path: 'README.md', deleted: true }]);
});

test('optimistic concurrency returns 409 Conflict with remote descriptors and no partial writes', async () => {
  const alice = users.get(`user_${'1'.repeat(32)}`);
  const created = await api('POST', '/api/cloud/projects', {
    token: alice.token,
    body: { name: 'conflict-proj' },
  });
  const projectId = created.json.id;

  const seed = await api('POST', `/api/cloud/projects/${projectId}/sync`, {
    token: alice.token,
    body: {
      files: [
        { path: 'a.txt', content: b64('alpha-v1') },
        { path: 'b.txt', content: b64('beta-v1') },
      ],
    },
  });
  assert.equal(seed.status, 200);
  assert.equal(seed.json.revision, 1);

  // Stale baseRevision on PUT /file -> 409 without modifying a.txt.
  const stalePut = await api('PUT', `/api/cloud/projects/${projectId}/file`, {
    token: alice.token,
    body: { path: 'a.txt', content: b64('alpha-stale'), baseRevision: 0 },
  });
  assert.equal(stalePut.status, 409);
  assert.equal(stalePut.json.errorKey, 'cloud.conflict');
  assert.equal(stalePut.json.reason, 'revision_mismatch');
  assert.equal(stalePut.json.revision, 1);
  assert.equal(stalePut.json.conflicts.length, 1);
  assert.equal(stalePut.json.conflicts[0].path, 'a.txt');
  assert.equal(stalePut.json.conflicts[0].sha256, sha256('alpha-v1'));
  assert.equal(stalePut.json.conflicts[0].size, Buffer.byteLength('alpha-v1'));
  assert.equal(stalePut.json.conflicts[0].deleted, false);
  assert.equal(typeof stalePut.json.conflicts[0].mtime, 'number');

  // Mismatched If-Match on PUT /file -> 409.
  const badIfMatch = await api('PUT', `/api/cloud/projects/${projectId}/file`, {
    token: alice.token,
    headers: { 'if-match': `"${sha256('wrong-content')}"` },
    body: { path: 'a.txt', content: b64('alpha-v2') },
  });
  assert.equal(badIfMatch.status, 409);
  assert.equal(badIfMatch.json.reason, 'sha256_mismatch');
  assert.equal(badIfMatch.json.revision, 1);
  assert.equal(badIfMatch.json.conflicts[0].sha256, sha256('alpha-v1'));

  // Matching If-Match on PUT /file -> 200.
  const goodIfMatch = await api('PUT', `/api/cloud/projects/${projectId}/file`, {
    token: alice.token,
    headers: { 'if-match': `"${sha256('alpha-v1')}"` },
    body: { path: 'a.txt', content: b64('alpha-v2') },
  });
  assert.equal(goodIfMatch.status, 200);
  assert.equal(goodIfMatch.json.revision, 2);
  assert.equal(goodIfMatch.json.sha256, sha256('alpha-v2'));

  // Partial-write protection on POST /sync: first file matches, second file conflicts.
  // Neither c.txt nor a.txt should be written, and revision must stay at 2.
  const partialConflict = await api('POST', `/api/cloud/projects/${projectId}/sync`, {
    token: alice.token,
    body: {
      baseRevision: 2,
      files: [
        { path: 'c.txt', content: b64('gamma-v1'), expectedSha256: null },
        { path: 'a.txt', content: b64('alpha-v3'), expectedSha256: sha256('alpha-v1') },
      ],
      deletes: ['b.txt'],
    },
  });
  assert.equal(partialConflict.status, 409);
  assert.equal(partialConflict.json.errorKey, 'cloud.conflict');
  assert.equal(partialConflict.json.reason, 'sha256_mismatch');
  assert.equal(partialConflict.json.revision, 2);
  assert.equal(partialConflict.json.conflicts.length, 1);
  assert.equal(partialConflict.json.conflicts[0].path, 'a.txt');
  assert.equal(partialConflict.json.conflicts[0].sha256, sha256('alpha-v2'));
  assert.equal(partialConflict.json.conflicts[0].deleted, false);

  // Verify zero partial writes occurred on disk and b.txt still exists.
  const afterConflict = await api('GET', `/api/cloud/projects/${projectId}/files`, { token: alice.token });
  assert.equal(afterConflict.status, 200);
  assert.equal(afterConflict.json.revision, 2);
  assert.deepEqual(
    afterConflict.json.files.map((f) => ({ path: f.path, sha256: f.sha256 })),
    [
      { path: 'a.txt', sha256: sha256('alpha-v2') },
      { path: 'b.txt', sha256: sha256('beta-v1') },
    ],
  );

  // Stale baseRevision on POST /sync referencing a missing file reports deleted: true.
  const staleSync = await api('POST', `/api/cloud/projects/${projectId}/sync`, {
    token: alice.token,
    body: {
      baseRevision: 1,
      files: [{ path: 'missing.txt', content: b64('new') }],
      deletes: ['b.txt'],
    },
  });
  assert.equal(staleSync.status, 409);
  assert.equal(staleSync.json.reason, 'revision_mismatch');
  assert.equal(staleSync.json.revision, 2);
  const missingConflict = staleSync.json.conflicts.find((c) => c.path === 'missing.txt');
  assert.deepEqual(missingConflict, {
    path: 'missing.txt',
    sha256: null,
    size: 0,
    mtime: null,
    deleted: true,
  });
});

test('omitting preconditions preserves backward-compatible unconditional writes', async () => {
  const alice = users.get(`user_${'1'.repeat(32)}`);
  const bob = users.get(`user_${'2'.repeat(32)}`);
  const created = await api('POST', '/api/cloud/projects', {
    token: alice.token,
    body: { name: 'compat-proj' },
  });
  const projectId = created.json.id;

  const w1 = await api('PUT', `/api/cloud/projects/${projectId}/file`, {
    token: alice.token,
    body: { path: 'notes.txt', content: b64('v1') },
  });
  assert.equal(w1.status, 200);
  assert.equal(w1.json.revision, 1);

  // Unconditional overwrite without baseRevision / expectedSha256 / If-Match still succeeds.
  const w2 = await api('PUT', `/api/cloud/projects/${projectId}/file`, {
    token: alice.token,
    body: { path: 'notes.txt', content: b64('v2') },
  });
  assert.equal(w2.status, 200);
  assert.equal(w2.json.revision, 2);
  assert.equal(w2.json.sha256, sha256('v2'));

  // Legacy string deletes array in /sync still works without preconditions.
  const s1 = await api('POST', `/api/cloud/projects/${projectId}/sync`, {
    token: alice.token,
    body: { files: [], deletes: ['notes.txt'] },
  });
  assert.equal(s1.status, 200);
  assert.equal(s1.json.revision, 3);
  assert.deepEqual(s1.json.applied, [{ path: 'notes.txt', deleted: true }]);

  // Another user cannot access Alice's project.
  const crossUser = await api('GET', `/api/cloud/projects/${projectId}/files`, { token: bob.token });
  assert.equal(crossUser.status, 404);
});
