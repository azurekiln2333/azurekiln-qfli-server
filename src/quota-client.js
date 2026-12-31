// HTTP transport layer for the optional quota service.
// Modeled after src/moderation-client.js: configured(), call(), __setTransport().
const crypto = require('node:crypto');

const DEFAULT_HOLD_TIMEOUT_MS = 800;
const DEFAULT_REPORT_TIMEOUT_MS = 3000;
const VALID_MODES = new Set(['off', 'observe', 'enforce']);
const UNAVAILABLE_MESSAGE = '额度检查服务暂不可用，请稍后再试';

class QuotaUnavailableError extends Error {
  constructor(message = UNAVAILABLE_MESSAGE, options = {}) {
    super(message);
    this.name = 'QuotaUnavailableError';
    this.code = 'quota.unavailable';
    this.status = options.status ?? 503;
    this.isTimeout = Boolean(options.isTimeout);
    this.isConnectionError = Boolean(options.isConnectionError);
  }
}

class QuotaDeniedError extends Error {
  constructor(status, reason, message, details = {}) {
    super(message);
    this.name = 'QuotaDeniedError';
    this.status = status;
    this.reason = reason;
    this.details = details;
  }
}

let transport = null;

function parseTimeoutMs(raw, fallback) {
  if (raw === undefined || raw === null || String(raw).trim() === '') return fallback;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 1) return fallback;
  return Math.min(30000, Math.max(50, parsed));
}

function settings() {
  const rawMode = (process.env.QFLI_QUOTA_MODE || 'off').trim().toLowerCase();
  const baseUrl = (process.env.QFLI_QUOTA_BASE_URL || '').trim().replace(/\/+$/, '');
  const appId = (process.env.QFLI_QUOTA_APP_ID || '').trim();
  const key = (process.env.QFLI_QUOTA_KEY || '').trim();
  const rawTimeout = process.env.QFLI_QUOTA_TIMEOUT_MS;
  return {
    mode: rawMode || 'off',
    baseUrl,
    appId,
    key,
    holdTimeoutMs: parseTimeoutMs(rawTimeout, DEFAULT_HOLD_TIMEOUT_MS),
    reportTimeoutMs: parseTimeoutMs(rawTimeout, DEFAULT_REPORT_TIMEOUT_MS),
  };
}

function isAllowedEndpointUrl(rawUrl) {
  let url;
  try {
    url = new URL(rawUrl);
  } catch {
    return false;
  }
  if (url.username || url.password || url.search || url.hash) return false;
  if (url.protocol === 'https:') return true;
  return url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
}

function configured() {
  const cfg = settings();
  return Boolean(cfg.baseUrl && cfg.appId && cfg.key && isAllowedEndpointUrl(cfg.baseUrl));
}

function httpSpec(operation, payload = {}) {
  switch (operation) {
    case 'hold':
      return ['POST', '/v1/holds', {
        requestKey: payload.requestKey,
        userId: payload.userId,
        operation: payload.operation,
        model: payload.model,
        estimate: payload.estimate,
        observe: Boolean(payload.observe),
      }, 'hold'];
    case 'settle': {
      const path = payload.holdId
        ? `/v1/holds/${encodeURIComponent(payload.holdId)}/settle`
        : `/v1/holds/by-request/${encodeURIComponent(payload.requestKey)}/settle`;
      const body = {
        outcome: payload.outcome,
        source: payload.source,
        usage: payload.usage,
        ...(payload.requestKey ? { requestKey: payload.requestKey } : {}),
        ...(payload.userId ? { userId: payload.userId } : {}),
        ...(payload.model ? { model: payload.model } : {}),
      };
      return ['POST', path, body, 'report'];
    }
    case 'release':
      return ['POST', `/v1/holds/${encodeURIComponent(payload.holdId)}/release`, {
        ...(payload.reason ? { reason: payload.reason } : {}),
        ...(payload.outcome ? { outcome: payload.outcome } : {}),
      }, 'report'];
    case 'releaseByRequest':
      return ['POST', `/v1/holds/by-request/${encodeURIComponent(payload.requestKey)}/release`, {
        ...(payload.reason ? { reason: payload.reason } : {}),
        ...(payload.outcome ? { outcome: payload.outcome } : {}),
      }, 'report'];
    case 'summary':
      return ['GET', `/v1/accounts/${encodeURIComponent(payload.userId)}/summary`, undefined, 'report'];
    case 'closingCheck':
      return ['GET', `/v1/accounts/${encodeURIComponent(payload.userId)}/closing-check`, undefined, 'report'];
    case 'closeAccount':
      return ['POST', `/v1/accounts/${encodeURIComponent(payload.userId)}/close`, {
        ...(payload.requestKey ? { requestKey: payload.requestKey } : {}),
        ...(payload.reason ? { reason: payload.reason } : {}),
      }, 'report'];
    default:
      throw new QuotaUnavailableError(`Unsupported quota operation: ${operation}`);
  }
}

function isTimeoutError(err) {
  if (!err) return false;
  return err.name === 'TimeoutError' || err.name === 'AbortError' || err.code === 'ABORT_ERR';
}

const IDEMPOTENT_OPERATIONS = new Set(['settle', 'release', 'releaseByRequest', 'closeAccount']);

async function call(operation, payload = {}, options = {}) {
  if (transport) return transport(operation, payload, options);
  const cfg = settings();
  if (!cfg.baseUrl || !cfg.appId || !cfg.key || !isAllowedEndpointUrl(cfg.baseUrl)) {
    throw new QuotaUnavailableError(UNAVAILABLE_MESSAGE, { isConnectionError: false });
  }
  const [method, path, body, timeoutKind] = httpSpec(operation, payload);
  const timeoutMs = timeoutKind === 'hold' ? cfg.holdTimeoutMs : cfg.reportTimeoutMs;
  const requestId = options.requestId || payload.requestId || crypto.randomUUID();
  const endpoint = new URL(`${cfg.baseUrl}${path}`);

  const headers = {
    accept: 'application/json',
    'x-app-id': cfg.appId,
    authorization: `Bearer ${cfg.key}`,
    'x-request-id': requestId,
  };
  if (body !== undefined) headers['content-type'] = 'application/json';

  let response;
  try {
    response = await fetch(endpoint, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    if (isTimeoutError(err)) {
      throw new QuotaUnavailableError(UNAVAILABLE_MESSAGE, { isTimeout: true });
    }
    throw new QuotaUnavailableError(UNAVAILABLE_MESSAGE, { isConnectionError: true });
  }

  const data = await response.json().catch(() => null);

  if (response.ok) {
    if (data && typeof data === 'object' && !Array.isArray(data)) return data;
    return { ok: true };
  }

  if (response.status === 402) {
    throw new QuotaDeniedError(
      402,
      typeof data?.reason === 'string' ? data.reason : 'quota_insufficient',
      typeof data?.error === 'string' ? data.error : '当前可用额度不足',
      data && typeof data === 'object' ? data : {},
    );
  }
  if (response.status === 403) {
    throw new QuotaDeniedError(
      403,
      typeof data?.reason === 'string' ? data.reason : 'account_paused',
      typeof data?.error === 'string' ? data.error : '账号当前已暂停使用该服务',
      data && typeof data === 'object' ? data : {},
    );
  }
  if (IDEMPOTENT_OPERATIONS.has(operation) && (response.status === 404 || response.status === 409)) {
    return { ok: true, idempotent: true, status: response.status, ...(data && typeof data === 'object' ? data : {}) };
  }

  throw new QuotaUnavailableError(UNAVAILABLE_MESSAGE, { status: response.status });
}

function __setTransport(fn) {
  transport = fn;
}

module.exports = {
  VALID_MODES,
  DEFAULT_HOLD_TIMEOUT_MS,
  DEFAULT_REPORT_TIMEOUT_MS,
  UNAVAILABLE_MESSAGE,
  QuotaUnavailableError,
  QuotaDeniedError,
  settings,
  isAllowedEndpointUrl,
  configured,
  call,
  __setTransport,
};
