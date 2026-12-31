// Business layer for the optional quota service.
// Supports three modes via QFLI_QUOTA_MODE: off (default), observe, enforce.
const client = require('./quota-client');
const { ApiError } = require('./gateway');
const { log } = require('./logging');

const QUOTA_INSUFFICIENT_MESSAGE = '当前可用额度不足，无法继续使用该服务';
const ACCOUNT_PAUSED_MESSAGE = '账号当前已暂停使用该服务，请稍后再试';
const QUOTA_UNAVAILABLE_MESSAGE = '额度检查服务暂不可用，请稍后再试';

function mode() {
  return client.settings().mode;
}

function isEnabled() {
  return mode() !== 'off';
}

function validateConfig() {
  const cfg = client.settings();
  if (!client.VALID_MODES.has(cfg.mode)) {
    throw new Error(`Invalid QFLI_QUOTA_MODE: "${cfg.mode}" (expected off, observe, or enforce)`);
  }
  const hasAny = Boolean(cfg.baseUrl || cfg.appId || cfg.key);
  if (cfg.mode === 'off') {
    if (hasAny && !(cfg.baseUrl && cfg.appId && cfg.key)) {
      throw new Error('Optional quota service is partially configured: QFLI_QUOTA_BASE_URL, QFLI_QUOTA_APP_ID, and QFLI_QUOTA_KEY must all be set together or left empty');
    }
    if (cfg.baseUrl && !client.isAllowedEndpointUrl(cfg.baseUrl)) {
      throw new Error('QFLI_QUOTA_BASE_URL must be a valid HTTPS URL (or loopback HTTP for local development)');
    }
    return cfg;
  }
  if (!cfg.baseUrl || !cfg.appId || !cfg.key) {
    throw new Error(`QFLI_QUOTA_MODE=${cfg.mode} requires QFLI_QUOTA_BASE_URL, QFLI_QUOTA_APP_ID, and QFLI_QUOTA_KEY`);
  }
  if (!client.isAllowedEndpointUrl(cfg.baseUrl)) {
    throw new Error('QFLI_QUOTA_BASE_URL must be a valid HTTPS URL (or loopback HTTP for local development)');
  }
  return cfg;
}

function positiveInt(value) {
  return Number.isInteger(value) && value > 0 ? value : undefined;
}

function isPausedDenial(status, reason, code) {
  return status === 403 || reason === 'account_paused' || code === 'quota.account_paused';
}

function denialApiError(status, reason, code) {
  if (isPausedDenial(status, reason, code)) {
    return new ApiError(403, ACCOUNT_PAUSED_MESSAGE, { errorKey: 'quota.account_paused' });
  }
  return new ApiError(402, QUOTA_INSUFFICIENT_MESSAGE, { errorKey: 'quota.insufficient' });
}

function unavailableApiError(err) {
  const apiError = new ApiError(503, QUOTA_UNAVAILABLE_MESSAGE, { errorKey: 'quota.unavailable' });
  apiError.quotaTimedOut = Boolean(err?.isTimeout);
  apiError.quotaConnectionError = Boolean(err?.isConnectionError);
  return apiError;
}

async function callHoldWithRetry(payload, options) {
  try {
    return await client.call('hold', payload, options);
  } catch (err) {
    if (err instanceof client.QuotaUnavailableError && err.isConnectionError) {
      log('quota.hold_retry', { requestKey: payload.requestKey, operation: payload.operation });
      return client.call('hold', payload, options);
    }
    throw err;
  }
}

async function hold({ requestKey, userId, operation, model, estimate, requestId }) {
  const currentMode = mode();
  if (currentMode === 'off') {
    return { allowed: true, mode: 'off', holdId: null, maxOutputTokens: undefined };
  }
  const observe = currentMode === 'observe';
  const payload = { requestKey, userId, operation, model, estimate, observe };
  let response;
  try {
    response = await callHoldWithRetry(payload, { requestId });
  } catch (err) {
    if (err instanceof client.QuotaDeniedError) {
      if (observe) {
        log('quota.hold_observed_denial', {
          requestKey, operation, status: err.status, reason: err.reason,
        });
        return {
          allowed: true,
          mode: currentMode,
          observedDenial: true,
          holdId: typeof err.details?.holdId === 'string' ? err.details.holdId : null,
          maxOutputTokens: positiveInt(err.details?.maxOutputTokens),
        };
      }
      throw denialApiError(err.status, err.reason, err.details?.errorKey || err.details?.code);
    }
    log('quota.hold_unavailable', {
      requestKey,
      operation,
      mode: currentMode,
      timedOut: Boolean(err?.isTimeout),
      connectionError: Boolean(err?.isConnectionError),
    }, 'error');
    if (observe) {
      return {
        allowed: true,
        mode: currentMode,
        unavailable: true,
        timedOut: Boolean(err?.isTimeout),
        holdId: null,
        maxOutputTokens: undefined,
      };
    }
    throw unavailableApiError(err);
  }

  if (response && response.allowed === false) {
    const status = response.status === 403 ? 403 : 402;
    if (observe) {
      log('quota.hold_observed_denial', {
        requestKey, operation, status, reason: response.reason,
      });
      return {
        allowed: true,
        mode: currentMode,
        observedDenial: true,
        holdId: typeof response.holdId === 'string' ? response.holdId : null,
        maxOutputTokens: positiveInt(response.maxOutputTokens),
      };
    }
    throw denialApiError(status, response.reason, response.errorKey || response.code);
  }

  return {
    allowed: true,
    mode: currentMode,
    holdId: typeof response?.holdId === 'string' ? response.holdId : null,
    maxOutputTokens: positiveInt(response?.maxOutputTokens),
  };
}

async function settle({ holdId, requestKey, userId, model, outcome, source, usage, requestId }) {
  if (!isEnabled()) return { ok: true, mode: 'off' };
  return client.call('settle', { holdId, requestKey, userId, model, outcome, source, usage }, { requestId });
}

async function release({ holdId, reason, outcome, requestId }) {
  if (!isEnabled()) return { ok: true, mode: 'off' };
  return client.call('release', { holdId, reason, outcome }, { requestId });
}

async function releaseByRequest({ requestKey, reason, outcome, requestId }) {
  if (!isEnabled()) return { ok: true, mode: 'off' };
  return client.call('releaseByRequest', { requestKey, reason, outcome }, { requestId });
}

async function summary({ userId, requestId }) {
  if (!isEnabled()) return { mode: 'off' };
  try {
    return await client.call('summary', { userId }, { requestId });
  } catch (err) {
    if (err instanceof ApiError) throw err;
    throw unavailableApiError(err);
  }
}

async function closingCheck({ userId, requestId }) {
  if (!isEnabled()) return { canClose: true, pendingItems: [] };
  try {
    return await client.call('closingCheck', { userId }, { requestId });
  } catch (err) {
    if (err instanceof ApiError) throw err;
    log('quota.closing_check_unavailable', { userId, timedOut: Boolean(err?.isTimeout) }, 'error');
    throw unavailableApiError(err);
  }
}

async function closeAccount({ userId, requestKey, reason, requestId }) {
  if (!isEnabled()) return { ok: true, mode: 'off' };
  return client.call('closeAccount', { userId, requestKey, reason }, { requestId });
}

module.exports = {
  QUOTA_INSUFFICIENT_MESSAGE,
  ACCOUNT_PAUSED_MESSAGE,
  QUOTA_UNAVAILABLE_MESSAGE,
  mode,
  isEnabled,
  validateConfig,
  hold,
  settle,
  release,
  releaseByRequest,
  summary,
  closingCheck,
  closeAccount,
  client,
};
