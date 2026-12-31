// Persistent outbox for reliable delivery of quota settle, release, and account close events.
// Lazily requires ./db so tests with QFLI_QUOTA_MODE=off do not require database setup.
const crypto = require('node:crypto');
const quotaService = require('./quota-service');
const { log } = require('./logging');

// Exponential backoff schedule: 1s, 5s, 30s, 2m, 10m, then every 30m.
const BACKOFF_MS = [1000, 5000, 30000, 120000, 600000];
const MAX_BACKOFF_MS = 1800000;
const STALE_STARTED_MS = 35 * 60 * 1000;
const WORKER_INTERVAL_MS = 5000;

let dbInstance = null;
let workerTimer = null;
const inFlight = new Set();

function getDb() {
  if (!dbInstance) dbInstance = require('./db');
  return dbInstance;
}

function nextBackoffMs(attempts) {
  if (!Number.isInteger(attempts) || attempts <= 1) return BACKOFF_MS[0];
  return BACKOFF_MS[attempts - 1] ?? MAX_BACKOFF_MS;
}

function safeJsonParse(text) {
  try {
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

async function recordStarted({ requestKey, userId, operation, model, inputTokens = 0, now = Date.now() }) {
  const db = getDb();
  const id = crypto.randomUUID();
  const payload = JSON.stringify({ requestKey, userId, operation, model, inputTokens });
  await db.prepare(
    `INSERT INTO quota_outbox
      (id, request_key, kind, user_id, hold_id, status, payload, attempts, next_retry_at, last_error, created_at, updated_at)
     VALUES (?, ?, 'ai.hold', ?, NULL, 'started', ?, 0, 0, NULL, ?, ?)`,
  ).run(id, requestKey, userId, payload, now, now);
  return { id, requestKey };
}

async function attachHold(requestKey, holdId, now = Date.now()) {
  if (!holdId) return;
  const db = getDb();
  await db.prepare(
    'UPDATE quota_outbox SET hold_id = ?, updated_at = ? WHERE request_key = ?',
  ).run(holdId, now, requestKey);
}

async function markCancelled(requestKey, now = Date.now()) {
  const db = getDb();
  await db.prepare(
    "UPDATE quota_outbox SET status = 'cancelled', updated_at = ? WHERE request_key = ?",
  ).run(now, requestKey);
}

async function enqueueSettlement({ requestKey, userId, holdId = null, kind, payload, now = Date.now() }) {
  const db = getDb();
  const serialized = JSON.stringify(payload || {});
  const updated = await db.prepare(
    `UPDATE quota_outbox
     SET kind = ?, hold_id = COALESCE(?, hold_id), status = 'pending', payload = ?,
         attempts = 0, next_retry_at = ?, last_error = NULL, updated_at = ?
     WHERE request_key = ?`,
  ).run(kind, holdId, serialized, now, now, requestKey);
  if (updated.changes === 0) {
    await db.prepare(
      `INSERT INTO quota_outbox
        (id, request_key, kind, user_id, hold_id, status, payload, attempts, next_retry_at, last_error, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 'pending', ?, 0, ?, NULL, ?, ?)`,
    ).run(crypto.randomUUID(), requestKey, kind, userId || '', holdId, serialized, now, now, now);
  }
}

async function insertAccountClose(tx, { requestKey, userId, reason = 'user_request', now = Date.now() }) {
  const payload = JSON.stringify({ requestKey, userId, reason });
  await tx.prepare(
    `INSERT INTO quota_outbox
      (id, request_key, kind, user_id, hold_id, status, payload, attempts, next_retry_at, last_error, created_at, updated_at)
     VALUES (?, ?, 'account.close', ?, NULL, 'pending', ?, 0, ?, NULL, ?, ?)`,
  ).run(crypto.randomUUID(), requestKey, userId, payload, now, now, now);
}

async function dispatchRow(row) {
  const payload = safeJsonParse(row.payload);
  switch (row.kind) {
    case 'ai.settle':
      return quotaService.settle({
        holdId: row.hold_id || payload.holdId || null,
        requestKey: row.request_key,
        userId: row.user_id,
        model: payload.model,
        outcome: payload.outcome,
        source: payload.source,
        usage: payload.usage,
        requestId: row.request_key,
      });
    case 'ai.release':
      if (row.hold_id || payload.holdId) {
        return quotaService.release({
          holdId: row.hold_id || payload.holdId,
          reason: payload.reason,
          outcome: payload.outcome,
          requestId: row.request_key,
        });
      }
      return quotaService.releaseByRequest({
        requestKey: row.request_key,
        reason: payload.reason,
        outcome: payload.outcome,
        requestId: row.request_key,
      });
    case 'ai.release_by_request':
      return quotaService.releaseByRequest({
        requestKey: row.request_key,
        reason: payload.reason,
        outcome: payload.outcome,
        requestId: row.request_key,
      });
    case 'account.close':
      return quotaService.closeAccount({
        userId: row.user_id,
        requestKey: row.request_key,
        reason: payload.reason || 'user_request',
        requestId: row.request_key,
      });
    default:
      throw new Error(`Unknown quota outbox kind: ${row.kind}`);
  }
}

async function deliverRow(row, now = Date.now()) {
  if (!row || row.status !== 'pending') return { delivered: false, skipped: true };
  if (inFlight.has(row.request_key)) return { delivered: false, skipped: true };
  inFlight.add(row.request_key);
  const db = getDb();
  try {
    await dispatchRow(row);
    await db.prepare(
      "UPDATE quota_outbox SET status = 'delivered', last_error = NULL, updated_at = ? WHERE id = ? AND status = 'pending'",
    ).run(now, row.id);
    return { delivered: true };
  } catch (err) {
    const attempts = Number(row.attempts || 0) + 1;
    const delayMs = nextBackoffMs(attempts);
    const nextRetryAt = now + delayMs;
    const errorText = String(err?.message || 'delivery_failed').slice(0, 500);
    await db.prepare(
      `UPDATE quota_outbox
       SET attempts = ?, next_retry_at = ?, last_error = ?, updated_at = ?
       WHERE id = ? AND status = 'pending'`,
    ).run(attempts, nextRetryAt, errorText, now, row.id);
    log('quota.outbox_retry_scheduled', {
      requestKey: row.request_key,
      kind: row.kind,
      attempts,
      delayMs,
    }, 'error');
    return { delivered: false, attempts, nextRetryAt };
  } finally {
    inFlight.delete(row.request_key);
  }
}

async function deliverByRequestKey(requestKey, now = Date.now()) {
  try {
    const db = getDb();
    const row = await db.prepare('SELECT * FROM quota_outbox WHERE request_key = ?').get(requestKey);
    if (!row || row.status !== 'pending') return { delivered: false, skipped: true };
    return await deliverRow(row, now);
  } catch (err) {
    log('quota.outbox_delivery_error', { requestKey, errorType: err?.name }, 'error');
    return { delivered: false };
  }
}

async function recoverStaleStarted(now = Date.now()) {
  const db = getDb();
  const cutoff = now - STALE_STARTED_MS;
  const staleRows = await db.prepare(
    "SELECT * FROM quota_outbox WHERE status = 'started' AND created_at <= ?",
  ).all(cutoff);
  for (const row of staleRows) {
    const existing = safeJsonParse(row.payload);
    const payload = JSON.stringify({
      ...existing,
      outcome: 'unknown',
      source: 'estimated',
      usage: {
        inputTokens: Number.isInteger(existing.inputTokens) ? existing.inputTokens : 0,
        cachedInputTokens: 0,
        outputTokens: 0,
      },
    });
    await db.prepare(
      `UPDATE quota_outbox
       SET kind = 'ai.settle', status = 'pending', payload = ?, next_retry_at = ?, updated_at = ?
       WHERE id = ? AND status = 'started'`,
    ).run(payload, now, now, row.id);
  }
  if (staleRows.length > 0) {
    log('quota.outbox_stale_recovered', { count: staleRows.length });
  }
  return staleRows.length;
}

async function processDue(now = Date.now(), limit = 50) {
  if (!quotaService.isEnabled()) return 0;
  const db = getDb();
  const rows = await db.prepare(
    "SELECT * FROM quota_outbox WHERE status = 'pending' AND next_retry_at <= ? ORDER BY next_retry_at ASC LIMIT ?",
  ).all(now, limit);
  let delivered = 0;
  for (const row of rows) {
    const result = await deliverRow(row, now);
    if (result.delivered) delivered += 1;
  }
  return delivered;
}

async function startWorker() {
  if (!quotaService.isEnabled() || workerTimer) return;
  try {
    await recoverStaleStarted();
    await processDue();
  } catch (err) {
    log('quota.outbox_startup_failed', { errorType: err?.name }, 'error');
  }
  workerTimer = setInterval(() => {
    processDue().catch((err) => {
      log('quota.outbox_poll_failed', { errorType: err?.name }, 'error');
    });
  }, WORKER_INTERVAL_MS);
  workerTimer.unref();
}

function stopWorker() {
  if (workerTimer) {
    clearInterval(workerTimer);
    workerTimer = null;
  }
}

module.exports = {
  BACKOFF_MS,
  MAX_BACKOFF_MS,
  STALE_STARTED_MS,
  nextBackoffMs,
  recordStarted,
  attachHold,
  markCancelled,
  enqueueSettlement,
  insertAccountClose,
  deliverRow,
  deliverByRequestKey,
  recoverStaleStarted,
  processDue,
  startWorker,
  stopWorker,
};
