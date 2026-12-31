// Optional quota service hooks, persistent outbox, AI usage reporting, and deactivation tests.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const express = require('express');

const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'qfli-quota-'));
process.env.DB_DRIVER = 'sqlite';
process.env.QFLI_DATA_DIR = DATA_DIR;
process.env.AZK_OAUTH2_BASE_URL = 'https://gateway.example.test';
process.env.AZK_OAUTH2_CLIENT_ID = 'qfli-client';
process.env.AZK_OAUTH2_CLIENT_SECRET = 'test-client-secret';

const userId = `user_${'c'.repeat(32)}`;
const gatewayUserId = 'gateway-quota-subject-1';

const utilPath = require.resolve('../src/util');
require.cache[utilPath] = {
  id: utilPath,
  filename: utilPath,
  loaded: true,
  exports: {
    authRequired(req, _res, next) {
      req.userId = req.get('x-test-user') || userId;
      req.user = { id: req.userId, username: 'tester', is_admin: false };
      next();
    },
    publicUser: async () => ({}),
  },
};

const auditPath = require.resolve('../src/audit');
require.cache[auditPath] = {
  id: auditPath,
  filename: auditPath,
  loaded: true,
  exports: {
    audit: async () => {},
    loadUsername: async () => null,
    terminalRateLimited: () => false,
    RETENTION_DAYS: 90,
  },
};

const db = require('../src/db');
const quotaClient = require('../src/quota-client');
const quotaService = require('../src/quota-service');
const quotaOutbox = require('../src/quota-outbox');
const ai = require('../src/ai-client');
const aiRouter = require('../src/routes/ai');
const deactivate = require('../src/deactivate');
const { ApiError } = require('../src/gateway');
const { requestContext } = require('../src/logging');

for (const layer of aiRouter.stack) {
  for (const handler of layer.route ? layer.route.stack : [layer]) {
    const original = handler.handle;
    if (original.length === 4) continue;
    handler.handle = (req, res, next) => {
      try { Promise.resolve(original(req, res, next)).catch(next); } catch (err) { next(err); }
    };
  }
}

const API_KEY = 'ai-test-key';
const TEST_MODEL = 'provider/model-v1';
const CATALOG = {
  object: 'list',
  data: [{ id: TEST_MODEL, object: 'model', created: 0, owned_by: 'provider' }],
};

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function startServer(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, '127.0.0.1', () => {
      resolve({
        server,
        base: `http://127.0.0.1:${server.address().port}`,
        close: () => new Promise((done) => {
          server.closeAllConnections?.();
          server.close(() => done());
        }),
      });
    });
  });
}

function startUpstream(handler) {
  return startServer((req, res) => {
    if (req.method === 'GET' && req.url === '/v1/models') {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify(CATALOG));
      return;
    }
    handler(req, res);
  });
}

function openSse(res) {
  res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
  res.on('error', () => {});
}

function sendSse(res, payload) {
  if (res.destroyed || res.writableEnded) return;
  res.write(`data: ${typeof payload === 'string' ? payload : JSON.stringify(payload)}\n\n`);
}

let appServer;
let appBase;

test.before(async () => {
  await db.ready;
  const app = express();
  app.use(requestContext);
  app.use(express.json({ limit: '4mb' }));
  app.use('/api/ai', aiRouter);
  app.use((err, req, res, _next) => {
    const status = err instanceof ApiError ? err.status : 500;
    if (err instanceof ApiError) {
      return res.status(status).json({ error: err.message, ...err.details, requestId: req.requestId });
    }
    res.status(500).json({ error: '服务器内部错误', requestId: req.requestId });
  });
  await new Promise((resolve) => { appServer = app.listen(0, '127.0.0.1', resolve); });
  appBase = `http://127.0.0.1:${appServer.address().port}`;
});

test.after(async () => {
  quotaOutbox.stopWorker();
  quotaClient.__setTransport(null);
  await new Promise((resolve) => { appServer.close(resolve); });
  db.close();
  fs.rmSync(DATA_DIR, { recursive: true, force: true });
});

function setQuotaEnv({ mode = 'off', baseUrl = '', appId = '', key = '', timeoutMs = '' } = {}) {
  process.env.QFLI_QUOTA_MODE = mode;
  process.env.QFLI_QUOTA_BASE_URL = baseUrl;
  process.env.QFLI_QUOTA_APP_ID = appId;
  process.env.QFLI_QUOTA_KEY = key;
  if (timeoutMs) process.env.QFLI_QUOTA_TIMEOUT_MS = String(timeoutMs);
  else delete process.env.QFLI_QUOTA_TIMEOUT_MS;
}

test.beforeEach(async () => {
  ai._resetLimits();
  quotaClient.__setTransport(null);
  setQuotaEnv({ mode: 'off' });
  process.env.QFLI_AI_API_KEY = API_KEY;
  process.env.QFLI_AI_TIMEOUT_MS = '5000';
  process.env.QFLI_AI_RATE_LIMIT = '100';
  process.env.QFLI_AI_CONCURRENCY = '4';
  process.env.QFLI_AI_MAX_INFLIGHT = '16';
  delete process.env.QFLI_AI_MAX_OUTPUT_TOKENS;
  await db.prepare('DELETE FROM quota_outbox').run();
});

async function postChat(payload, headers = {}) {
  const response = await fetch(`${appBase}/api/ai/chat`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-test-user': userId, ...headers },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(10000),
  });
  return { status: response.status, body: await response.json(), requestId: response.headers.get('x-request-id') };
}

// ---- 1. Startup configuration validation ----

test('validateConfig accepts default off mode and rejects partial or invalid configs', () => {
  setQuotaEnv({ mode: 'off' });
  assert.equal(quotaService.validateConfig().mode, 'off');

  setQuotaEnv({ mode: 'invalid' });
  assert.throws(() => quotaService.validateConfig(), /Invalid QFLI_QUOTA_MODE/);

  // Partial configuration in off mode (URL set without key/appId) fails fast.
  setQuotaEnv({ mode: 'off', baseUrl: 'https://quota.example.test' });
  assert.throws(() => quotaService.validateConfig(), /partially configured/);

  // Observe mode missing key fails fast.
  setQuotaEnv({ mode: 'observe', baseUrl: 'https://quota.example.test', appId: 'qfli', key: '' });
  assert.throws(() => quotaService.validateConfig(), /requires QFLI_QUOTA_BASE_URL/);

  // Enforce mode missing base URL fails fast.
  setQuotaEnv({ mode: 'enforce', baseUrl: '', appId: 'qfli', key: 'secret' });
  assert.throws(() => quotaService.validateConfig(), /requires QFLI_QUOTA_BASE_URL/);

  // Non-HTTPS non-loopback URL rejected.
  setQuotaEnv({ mode: 'enforce', baseUrl: 'http://quota.example.test', appId: 'qfli', key: 'secret' });
  assert.throws(() => quotaService.validateConfig(), /HTTPS/);

  // Complete loopback config accepted.
  setQuotaEnv({ mode: 'enforce', baseUrl: 'http://127.0.0.1:4100', appId: 'qfli', key: 'secret' });
  assert.equal(quotaService.validateConfig().mode, 'enforce');
});

// ---- 2. HTTP transport headers & idempotency ----

test('quota-client sends X-App-Id, Bearer token, X-Request-Id and treats 409 settle as idempotent', async (t) => {
  const seen = [];
  const srv = await startServer(async (req, res) => {
    const raw = await readBody(req);
    seen.push({ method: req.method, url: req.url, headers: req.headers, body: raw ? JSON.parse(raw) : null });
    res.setHeader('content-type', 'application/json');
    if (req.url === '/v1/holds') {
      res.end(JSON.stringify({ allowed: true, holdId: 'hold_1', maxOutputTokens: 2048 }));
      return;
    }
    if (req.url === '/v1/holds/hold_1/settle') {
      res.statusCode = 409;
      res.end(JSON.stringify({ error: 'already_settled' }));
      return;
    }
    res.statusCode = 404;
    res.end(JSON.stringify({ error: 'not_found' }));
  });
  t.after(srv.close);

  setQuotaEnv({ mode: 'enforce', baseUrl: srv.base, appId: 'qflistudio', key: 'quota-secret-key' });
  const holdRes = await quotaClient.call('hold', {
    requestKey: 'req-http-1',
    userId,
    operation: 'ai.chat',
    model: TEST_MODEL,
    estimate: { inputTokens: 10, maxOutputTokens: 4096 },
    observe: false,
  }, { requestId: 'req-http-1' });
  assert.equal(holdRes.holdId, 'hold_1');
  assert.equal(seen[0].headers['x-app-id'], 'qflistudio');
  assert.equal(seen[0].headers.authorization, 'Bearer quota-secret-key');
  assert.equal(seen[0].headers['x-request-id'], 'req-http-1');

  // Duplicate settle returning 409 is treated as idempotent success.
  const settleRes = await quotaClient.call('settle', {
    holdId: 'hold_1',
    requestKey: 'req-http-1',
    outcome: 'completed',
    source: 'upstream',
    usage: { inputTokens: 10, cachedInputTokens: 0, outputTokens: 5 },
  }, { requestId: 'req-http-1' });
  assert.equal(settleRes.ok, true);
  assert.equal(settleRes.idempotent, true);
});

// ---- 3. Hold denied (402) & account paused (403) ----

test('hold denied returns HTTP 402 quota.insufficient and cancels outbox row', async (t) => {
  let upstreamCalls = 0;
  const upstream = await startUpstream((_req, res) => {
    upstreamCalls += 1;
    res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'ok' } }] }));
  });
  t.after(upstream.close);
  process.env.QFLI_AI_BASE_URL = upstream.base;
  setQuotaEnv({ mode: 'enforce', baseUrl: 'https://quota.example.test', appId: 'qfli', key: 'k' });

  quotaClient.__setTransport(async (op) => {
    if (op === 'hold') {
      throw new quotaClient.QuotaDeniedError(402, 'quota_insufficient', 'Quota insufficient');
    }
    return { ok: true };
  });

  const res = await postChat({ messages: [{ role: 'user', content: 'hello' }] });
  assert.equal(res.status, 402);
  assert.equal(res.body.errorKey, 'quota.insufficient');
  assert.ok(typeof res.body.error === 'string' && res.body.error.length > 0);
  assert.equal(upstreamCalls, 0);

  const row = await db.prepare('SELECT status FROM quota_outbox WHERE request_key = ?').get(res.requestId);
  assert.equal(row.status, 'cancelled');
});

test('account paused returns HTTP 403 quota.account_paused and cancels outbox row', async (t) => {
  let upstreamCalls = 0;
  const upstream = await startUpstream((_req, res) => {
    upstreamCalls += 1;
    res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'ok' } }] }));
  });
  t.after(upstream.close);
  process.env.QFLI_AI_BASE_URL = upstream.base;
  setQuotaEnv({ mode: 'enforce', baseUrl: 'https://quota.example.test', appId: 'qfli', key: 'k' });

  quotaClient.__setTransport(async (op) => {
    if (op === 'hold') {
      return { allowed: false, status: 403, reason: 'account_paused' };
    }
    return { ok: true };
  });

  const res = await postChat({ messages: [{ role: 'user', content: 'hello' }] });
  assert.equal(res.status, 403);
  assert.equal(res.body.errorKey, 'quota.account_paused');
  assert.equal(upstreamCalls, 0);

  const row = await db.prepare('SELECT status FROM quota_outbox WHERE request_key = ?').get(res.requestId);
  assert.equal(row.status, 'cancelled');
});

// ---- 4. Unavailable in enforce (503) vs observe (pass-through + outbox) ----

test('quota unavailable blocks with 503 in enforce mode but passes through and queues settlement in observe mode', async (t) => {
  let upstreamCalls = 0;
  const upstream = await startUpstream(async (req, res) => {
    await readBody(req);
    upstreamCalls += 1;
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({
      choices: [{ message: { role: 'assistant', content: 'hello world' } }],
      usage: { prompt_tokens: 12, completion_tokens: 6, total_tokens: 18 },
    }));
  });
  t.after(upstream.close);
  process.env.QFLI_AI_BASE_URL = upstream.base;

  const ops = [];
  quotaClient.__setTransport(async (op, payload) => {
    ops.push({ op, payload });
    throw new quotaClient.QuotaUnavailableError('down', { isConnectionError: true });
  });

  // Enforce mode -> 503, retries hold once with same requestKey, no upstream call.
  setQuotaEnv({ mode: 'enforce', baseUrl: 'https://quota.example.test', appId: 'qfli', key: 'k' });
  const enforced = await postChat({ messages: [{ role: 'user', content: 'hi' }] });
  assert.equal(enforced.status, 503);
  assert.equal(enforced.body.errorKey, 'quota.unavailable');
  assert.equal(upstreamCalls, 0);
  const holdAttempts = ops.filter((e) => e.op === 'hold');
  assert.equal(holdAttempts.length, 2, 'hold retries once on connection error');
  assert.equal(holdAttempts[0].payload.requestKey, holdAttempts[1].payload.requestKey);

  // Observe mode -> allows request, queues settlement in outbox for retry.
  ops.length = 0;
  setQuotaEnv({ mode: 'observe', baseUrl: 'https://quota.example.test', appId: 'qfli', key: 'k' });
  const observed = await postChat({ messages: [{ role: 'user', content: 'hi' }] });
  assert.equal(observed.status, 200);
  assert.equal(observed.body.message.content, 'hello world');
  assert.equal(upstreamCalls, 1);
  assert.equal(ops[0].payload.observe, true);

  const row = await db.prepare('SELECT status, kind, attempts FROM quota_outbox WHERE request_key = ?').get(observed.requestId);
  assert.equal(row.status, 'pending');
  assert.equal(row.kind, 'ai.settle');
  assert.equal(row.attempts, 1);
});

// ---- 5. Hold timeout + by-request/{requestKey}/release ----

test('hold timeout in enforce mode returns 503 and sends releaseByRequest', async (t) => {
  const upstream = await startUpstream((_req, res) => {
    res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'ok' } }] }));
  });
  t.after(upstream.close);
  process.env.QFLI_AI_BASE_URL = upstream.base;
  setQuotaEnv({ mode: 'enforce', baseUrl: 'https://quota.example.test', appId: 'qfli', key: 'k' });

  const ops = [];
  quotaClient.__setTransport(async (op, payload) => {
    ops.push({ op, payload });
    if (op === 'hold') {
      throw new quotaClient.QuotaUnavailableError('timeout', { isTimeout: true });
    }
    return { ok: true };
  });

  const res = await postChat({ messages: [{ role: 'user', content: 'hi' }] });
  assert.equal(res.status, 503);
  assert.equal(res.body.errorKey, 'quota.unavailable');

  // Timeout should NOT retry hold; it should releaseByRequest instead.
  assert.equal(ops.filter((e) => e.op === 'hold').length, 1);
  const releaseOp = ops.find((e) => e.op === 'releaseByRequest');
  assert.ok(releaseOp, 'releaseByRequest called after hold timeout');
  assert.equal(releaseOp.payload.requestKey, res.requestId);

  const row = await db.prepare('SELECT status, kind FROM quota_outbox WHERE request_key = ?').get(res.requestId);
  assert.equal(row.kind, 'ai.release_by_request');
  assert.equal(row.status, 'delivered');
});

// ---- 6. max_tokens forwarding & cached input tokens preservation ----

test('chat passes min(serviceCap, holdMaxOutputTokens) as max_tokens and preserves cachedInputTokens internally', async (t) => {
  let seenUpstream;
  const upstream = await startUpstream(async (req, res) => {
    seenUpstream = JSON.parse(await readBody(req));
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({
      choices: [{ message: { role: 'assistant', content: 'done' } }],
      usage: {
        prompt_tokens: 100,
        completion_tokens: 25,
        total_tokens: 125,
        prompt_tokens_details: { cached_tokens: 60 },
      },
    }));
  });
  t.after(upstream.close);
  process.env.QFLI_AI_BASE_URL = upstream.base;
  process.env.QFLI_AI_MAX_OUTPUT_TOKENS = '4096';
  setQuotaEnv({ mode: 'enforce', baseUrl: 'https://quota.example.test', appId: 'qfli', key: 'k' });

  const ops = [];
  quotaClient.__setTransport(async (op, payload) => {
    ops.push({ op, payload });
    if (op === 'hold') return { allowed: true, holdId: 'hold_cap', maxOutputTokens: 1500 };
    return { ok: true };
  });

  const res = await postChat({ messages: [{ role: 'user', content: 'write code' }] });
  assert.equal(res.status, 200);
  // Upstream received min(4096, 1500) = 1500.
  assert.equal(seenUpstream.max_tokens, 1500);
  // Client-facing usage shape is unchanged (no cached tokens leaked).
  assert.deepEqual(res.body.usage, { prompt_tokens: 100, completion_tokens: 25, total_tokens: 125 });

  // Internal settle payload includes cachedInputTokens.
  const settleOp = ops.find((e) => e.op === 'settle');
  assert.ok(settleOp);
  assert.equal(settleOp.payload.holdId, 'hold_cap');
  assert.equal(settleOp.payload.outcome, 'completed');
  assert.equal(settleOp.payload.source, 'upstream');
  assert.deepEqual(settleOp.payload.usage, {
    inputTokens: 100,
    cachedInputTokens: 60,
    outputTokens: 25,
  });
});

// ---- 7. Settle failure + exponential backoff retry + stale recovery ----

test('settle failure keeps outbox pending with exponential backoff and retries to delivery', async (t) => {
  const upstream = await startUpstream(async (req, res) => {
    await readBody(req);
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({
      choices: [{ message: { role: 'assistant', content: 'ok' } }],
      usage: { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30, prompt_cache_hit_tokens: 8 },
    }));
  });
  t.after(upstream.close);
  process.env.QFLI_AI_BASE_URL = upstream.base;
  setQuotaEnv({ mode: 'enforce', baseUrl: 'https://quota.example.test', appId: 'qfli', key: 'k' });

  let failSettle = true;
  let settleCalls = 0;
  quotaClient.__setTransport(async (op) => {
    if (op === 'hold') return { allowed: true, holdId: 'hold_retry', maxOutputTokens: 4096 };
    if (op === 'settle') {
      settleCalls += 1;
      if (failSettle) throw new quotaClient.QuotaUnavailableError('temporary');
      return { ok: true };
    }
    return { ok: true };
  });

  // Backoff schedule check: 1s, 5s, 30s, 2m, 10m, then 30m.
  assert.deepEqual(
    [1, 2, 3, 4, 5, 6, 7].map((n) => quotaOutbox.nextBackoffMs(n)),
    [1000, 5000, 30000, 120000, 600000, 1800000, 1800000],
  );

  // User response succeeds even though settle fails.
  const res = await postChat({ messages: [{ role: 'user', content: 'retry test' }] });
  assert.equal(res.status, 200);
  assert.equal(settleCalls, 1);

  const pendingRow = await db.prepare('SELECT * FROM quota_outbox WHERE request_key = ?').get(res.requestId);
  assert.equal(pendingRow.status, 'pending');
  assert.equal(pendingRow.attempts, 1);

  // Not due yet -> processDue does nothing.
  const beforeDue = await quotaOutbox.processDue(pendingRow.next_retry_at - 1);
  assert.equal(beforeDue, 0);

  // Now quota service recovers -> processDue delivers the row.
  failSettle = false;
  const delivered = await quotaOutbox.processDue(pendingRow.next_retry_at);
  assert.equal(delivered, 1);
  assert.equal(settleCalls, 2);

  const finalRow = await db.prepare('SELECT status FROM quota_outbox WHERE request_key = ?').get(res.requestId);
  assert.equal(finalRow.status, 'delivered');
});

test('startup recovery transitions stale started rows older than 35 minutes to outcome unknown', async () => {
  setQuotaEnv({ mode: 'enforce', baseUrl: 'https://quota.example.test', appId: 'qfli', key: 'k' });
  const now = 2000000000000;
  await quotaOutbox.recordStarted({
    requestKey: 'stale-req-1',
    userId,
    operation: 'ai.chat',
    model: TEST_MODEL,
    inputTokens: 42,
    now: now - (36 * 60 * 1000),
  });
  await quotaOutbox.attachHold('stale-req-1', 'hold_stale_1', now - (36 * 60 * 1000));
  await quotaOutbox.recordStarted({
    requestKey: 'fresh-req-2',
    userId,
    operation: 'ai.chat',
    model: TEST_MODEL,
    inputTokens: 15,
    now: now - (10 * 60 * 1000),
  });

  const recovered = await quotaOutbox.recoverStaleStarted(now);
  assert.equal(recovered, 1);

  const stale = await db.prepare('SELECT * FROM quota_outbox WHERE request_key = ?').get('stale-req-1');
  assert.equal(stale.status, 'pending');
  assert.equal(stale.kind, 'ai.settle');
  assert.equal(JSON.parse(stale.payload).outcome, 'unknown');

  const fresh = await db.prepare('SELECT * FROM quota_outbox WHERE request_key = ?').get('fresh-req-2');
  assert.equal(fresh.status, 'started');
});

// ---- 8. Upstream 4xx/5xx release & internal validation failure release ----

test('upstream 5xx releases hold and internal response validation failure releases with outcome our_failure', async (t) => {
  let mode = '500';
  const upstream = await startUpstream(async (req, res) => {
    await readBody(req);
    if (mode === '500') {
      res.statusCode = 500;
      res.end('upstream error');
      return;
    }
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: '' } }] }));
  });
  t.after(upstream.close);
  process.env.QFLI_AI_BASE_URL = upstream.base;
  setQuotaEnv({ mode: 'enforce', baseUrl: 'https://quota.example.test', appId: 'qfli', key: 'k' });

  const ops = [];
  quotaClient.__setTransport(async (op, payload) => {
    ops.push({ op, payload });
    if (op === 'hold') return { allowed: true, holdId: `hold_${ops.length}`, maxOutputTokens: 2048 };
    return { ok: true };
  });

  const err500 = await postChat({ messages: [{ role: 'user', content: 'fail upstream' }] });
  assert.equal(err500.status, 503);
  const rel1 = ops.find((e) => e.op === 'release');
  assert.ok(rel1);
  assert.equal(rel1.payload.outcome, 'upstream_error');

  ops.length = 0;
  mode = 'invalid_body';
  const err502 = await postChat({ messages: [{ role: 'user', content: 'bad response' }] });
  assert.equal(err502.status, 502);
  const rel2 = ops.find((e) => e.op === 'release');
  assert.ok(rel2);
  assert.equal(rel2.payload.outcome, 'our_failure');
});

// ---- 9. Streaming: max_tokens, premature EOF, and mid-stream client disconnect ----

test('stream without [DONE] settles interrupted with byte-estimated output tokens or preserved upstream usage', async (t) => {
  let seenUpstream;
  let sendUsageBeforeDrop = false;
  const upstream = await startUpstream(async (req, res) => {
    seenUpstream = JSON.parse(await readBody(req));
    openSse(res);
    sendSse(res, { choices: [{ delta: { content: 'partial output text' } }] });
    if (sendUsageBeforeDrop) {
      sendSse(res, {
        choices: [],
        usage: { prompt_tokens: 30, completion_tokens: 7, total_tokens: 37, prompt_tokens_details: { cached_tokens: 10 } },
      });
    }
    res.end(); // Ends without [DONE].
  });
  t.after(upstream.close);
  process.env.QFLI_AI_BASE_URL = upstream.base;
  process.env.QFLI_AI_MAX_OUTPUT_TOKENS = '4096';
  setQuotaEnv({ mode: 'enforce', baseUrl: 'https://quota.example.test', appId: 'qfli', key: 'k' });

  const ops = [];
  quotaClient.__setTransport(async (op, payload) => {
    ops.push({ op, payload });
    if (op === 'hold') return { allowed: true, holdId: `hold_stream_${ops.length}`, maxOutputTokens: 1024 };
    return { ok: true };
  });

  // Case 1: No upstream usage received -> source: "estimated".
  const r1 = await fetch(`${appBase}/api/ai/chat/stream`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-test-user': userId },
    body: JSON.stringify({ messages: [{ role: 'user', content: 'stream me' }] }),
  });
  await r1.text();
  assert.equal(seenUpstream.max_tokens, 1024);
  const settle1 = ops.find((e) => e.op === 'settle');
  assert.ok(settle1);
  assert.equal(settle1.payload.outcome, 'interrupted');
  assert.equal(settle1.payload.source, 'estimated');
  assert.equal(settle1.payload.usage.outputTokens, Math.ceil(Buffer.byteLength('partial output text') / 3));

  // Case 2: Upstream usage was received before premature end -> source: "upstream".
  ops.length = 0;
  sendUsageBeforeDrop = true;
  const r2 = await fetch(`${appBase}/api/ai/chat/stream`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-test-user': userId },
    body: JSON.stringify({ messages: [{ role: 'user', content: 'stream me again' }] }),
  });
  await r2.text();
  const settle2 = ops.find((e) => e.op === 'settle');
  assert.ok(settle2);
  assert.equal(settle2.payload.outcome, 'interrupted');
  assert.equal(settle2.payload.source, 'upstream');
  assert.deepEqual(settle2.payload.usage, { inputTokens: 30, cachedInputTokens: 10, outputTokens: 7 });
});

test('client disconnect mid-stream settles interrupted with estimated output tokens', async (t) => {
  let releaseUpstream;
  const upstream = await startUpstream(async (req, res) => {
    await readBody(req);
    openSse(res);
    sendSse(res, { choices: [{ delta: { content: 'chunk-before-abort' } }] });
    await new Promise((resolve) => {
      releaseUpstream = resolve;
      req.on('close', resolve);
    });
    res.end();
  });
  t.after(() => {
    releaseUpstream?.();
    return upstream.close();
  });
  process.env.QFLI_AI_BASE_URL = upstream.base;
  setQuotaEnv({ mode: 'enforce', baseUrl: 'https://quota.example.test', appId: 'qfli', key: 'k' });

  let settleResolve;
  const settledPromise = new Promise((resolve) => { settleResolve = resolve; });
  quotaClient.__setTransport(async (op, payload) => {
    if (op === 'hold') return { allowed: true, holdId: 'hold_abort', maxOutputTokens: 2048 };
    if (op === 'settle') {
      settleResolve(payload);
      return { ok: true };
    }
    return { ok: true };
  });

  const controller = new AbortController();
  const response = await fetch(`${appBase}/api/ai/chat/stream`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-test-user': userId },
    body: JSON.stringify({ messages: [{ role: 'user', content: 'abort me' }] }),
    signal: controller.signal,
  });
  const reader = response.body.getReader();
  await reader.read(); // Read initial chunk(s) then abort.
  controller.abort();
  await reader.cancel().catch(() => {});

  const settlePayload = await settledPromise;
  assert.equal(settlePayload.outcome, 'interrupted');
  assert.equal(settlePayload.source, 'estimated');
  assert.ok(settlePayload.usage.outputTokens >= 1);
});

// ---- 10. /api/ai/models and /api/ai/web_fetch do NOT invoke quota holds ----

test('/api/ai/models and /api/ai/web_fetch do not invoke quota holds', async (t) => {
  const upstream = await startUpstream((_req, res) => res.end('{}'));
  t.after(upstream.close);
  process.env.QFLI_AI_BASE_URL = upstream.base;
  setQuotaEnv({ mode: 'enforce', baseUrl: 'https://quota.example.test', appId: 'qfli', key: 'k' });

  let quotaCalls = 0;
  quotaClient.__setTransport(async () => {
    quotaCalls += 1;
    throw new Error('should not be called');
  });

  const modelsRes = await fetch(`${appBase}/api/ai/models`, {
    headers: { 'x-test-user': userId },
  });
  assert.equal(modelsRes.status, 200);

  const webRes = await fetch(`${appBase}/api/ai/web_fetch`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-test-user': userId },
    body: JSON.stringify({ url: 'http://127.0.0.1/blocked' }),
  });
  assert.equal(webRes.status, 400);
  assert.equal(quotaCalls, 0);
});

// ---- 11. Account deactivation closing-check & account.close outbox insertion ----

test('account deactivation enforces closing-check and inserts account.close into quota_outbox in the same transaction', async () => {
  await db.prepare('INSERT OR REPLACE INTO users (id, gateway_user_id) VALUES (?, ?)').run(userId, gatewayUserId);
  await db.prepare('INSERT OR REPLACE INTO user_state (user_id) VALUES (?)').run(userId);
  setQuotaEnv({ mode: 'enforce', baseUrl: 'https://quota.example.test', appId: 'qfli', key: 'k' });

  const originalFetch = global.fetch;
  let gatewayCalls = 0;
  global.fetch = async () => {
    gatewayCalls += 1;
    return Response.json({ status: 'deleted', tokens_revoked: true });
  };

  try {
    const user = await db.prepare('SELECT * FROM users WHERE id = ?').get(userId);

    // 1. Quota service unavailable -> 503, does not skip, user intact.
    quotaClient.__setTransport(async (op) => {
      if (op === 'closingCheck') throw new quotaClient.QuotaUnavailableError('down');
      return { ok: true };
    });
    await assert.rejects(
      () => deactivate.deactivateUser(user),
      (err) => err.status === 503 && err.details?.errorKey === 'quota.unavailable',
    );
    assert.equal(gatewayCalls, 0);
    assert.ok(await db.prepare('SELECT 1 FROM users WHERE id = ?').get(userId));

    // 2. Pending items returned -> 409 with pendingItems for confirmation.
    quotaClient.__setTransport(async (op) => {
      if (op === 'closingCheck') {
        return { canClose: false, pendingItems: [{ type: 'active_hold', count: 1 }] };
      }
      return { ok: true };
    });
    await assert.rejects(
      () => deactivate.deactivateUser(user),
      (err) => err.status === 409 &&
        err.details?.errorKey === 'quota.closing_confirmation_required' &&
        err.details?.pendingItems?.length === 1,
    );
    assert.equal(gatewayCalls, 0);

    // 3. Confirmed deactivation -> deletes local user, inserts account.close in same tx, delivers closeAccount.
    const quotaOps = [];
    quotaClient.__setTransport(async (op, payload) => {
      quotaOps.push({ op, payload });
      if (op === 'closingCheck') return { canClose: true, pendingItems: [] };
      if (op === 'closeAccount') return { ok: true };
      return { ok: true };
    });

    const result = await deactivate.deactivateUser(user);
    assert.equal(result.status, 'deactivated');
    assert.equal(gatewayCalls, 1);
    assert.equal(await db.prepare('SELECT 1 FROM users WHERE id = ?').get(userId), undefined);

    // account.close row survives user deletion (no FK to users) and is marked delivered.
    const closeRow = await db.prepare("SELECT * FROM quota_outbox WHERE kind = 'account.close' AND user_id = ?").get(userId);
    assert.ok(closeRow);
    assert.equal(closeRow.status, 'delivered');
    assert.ok(quotaOps.some((e) => e.op === 'closeAccount' && e.payload.userId === userId));
  } finally {
    global.fetch = originalFetch;
  }
});
