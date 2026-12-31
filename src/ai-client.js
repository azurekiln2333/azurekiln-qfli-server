// AI 转接：服务端配置上游地址和密钥。
// 模型来自上游标准列表，客户端可从列表中选择。
const crypto = require('node:crypto');
const { ApiError } = require('./gateway');
const { log, stage } = require('./logging');
const { StringDecoder } = require('node:string_decoder');
const quotaService = require('./quota-service');
const quotaOutbox = require('./quota-outbox');

const MODELS_CACHE_MS = 60 * 1000;
const DEFAULT_MAX_OUTPUT_TOKENS = 8192;
const MAX_MODELS = 4096;
const MAX_REQUEST_BYTES = 512 * 1024;
const MAX_MESSAGE_BYTES = 256 * 1024;
const MAX_ARGUMENT_BYTES = 256 * 1024;
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const MAX_RESPONSE_TEXT = 512 * 1024;
// 流式回合额外限制：思考正文、上游总字节、单行长度。
const MAX_REASONING_TEXT = 512 * 1024;
const MAX_REASONING_BYTES = 256 * 1024;
const MAX_STREAM_BYTES = 4 * 1024 * 1024;
const MAX_LINE_BYTES = 1024 * 1024;
const MAX_TOOLS_BYTES = 64 * 1024;
const MAX_MESSAGES = 100;
const MAX_TOOL_CALLS = 16;
const MAX_TOOLS = 64;
const RATE_WINDOW_MS = 60 * 1000;
const MESSAGE_KEYS = ['role', 'content', 'tool_calls', 'tool_call_id', 'reasoning_content'];
const ROLES = new Set(['system', 'user', 'assistant', 'tool']);
const NAME_PATTERN = /^[A-Za-z0-9_.:-]{1,64}$/;

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function onlyKeys(value, allowed) {
  return Object.keys(value).every(key => allowed.includes(key));
}

function boundedInt(value, fallback, min, max) {
  const number = Number(value);
  if (!Number.isInteger(number)) return fallback;
  return Math.min(max, Math.max(min, number));
}

function limits() {
  return {
    timeoutMs: boundedInt(process.env.QFLI_AI_TIMEOUT_MS, 60000, 100, 120000),
    streamIdleMs: boundedInt(process.env.QFLI_AI_STREAM_IDLE_MS, 60000, 5000, 300000),
    streamMaxMs: boundedInt(process.env.QFLI_AI_STREAM_MAX_MS, 600000, 60000, 1800000),
    rate: boundedInt(process.env.QFLI_AI_RATE_LIMIT, 20, 1, 600),
    concurrency: boundedInt(process.env.QFLI_AI_CONCURRENCY, 2, 1, 8),
    maxInflight: boundedInt(process.env.QFLI_AI_MAX_INFLIGHT, 16, 1, 64),
    maxOutputTokens: boundedInt(process.env.QFLI_AI_MAX_OUTPUT_TOKENS, DEFAULT_MAX_OUTPUT_TOKENS, 1, 131072),
  };
}

function configuration() {
  const base = (process.env.QFLI_AI_BASE_URL || '').trim();
  const key = (process.env.QFLI_AI_API_KEY || '').trim();
  if (!base || !key) throw new ApiError(503, 'AI 服务未配置');
  let url;
  try { url = new URL(base); } catch { throw new ApiError(503, 'AI 服务地址无效'); }
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (url.username || url.password || url.search || url.hash ||
      (url.protocol !== 'https:' && !(local && url.protocol === 'http:'))) {
    throw new ApiError(503, 'AI 服务地址需要 HTTPS');
  }
  const prefix = url.pathname.replace(/\/+$/, '');
  const apiBase = `${url.origin}${/\/v1$/.test(prefix) ? prefix : `${prefix}/v1`}`;
  return { endpoint: `${apiBase}/chat/completions`, modelsEndpoint: `${apiBase}/models`,
    key, ...limits() };
}

// Model IDs are opaque upstream identifiers, including provider/name and tags.
function validModelId(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 256 &&
    !/[\s\x00-\x1f\x7f]/.test(value);
}

// 推理强度是上游的扩展参数，默认不启用。只有运维在
// QFLI_AI_REASONING_EFFORTS 里显式列出时才向客户端公布并向上游透传，
// 避免把不支持的字段发给上游。
const MAX_REASONING_EFFORTS = 8;
function reasoningEfforts() {
  const raw = (process.env.QFLI_AI_REASONING_EFFORTS || '').trim();
  if (!raw) return [];
  const seen = new Set();
  const list = [];
  for (const part of raw.split(',')) {
    const value = part.trim().toLowerCase();
    if (!/^[a-z][a-z0-9_-]{0,15}$/.test(value)) continue;
    if (seen.has(value)) continue;
    seen.add(value);
    list.push(value);
    if (list.length >= MAX_REASONING_EFFORTS) break;
  }
  return list;
}

function validateToolCalls(list, status, { allowIndex = false } = {}) {
  if (!Array.isArray(list) || list.length < 1 || list.length > MAX_TOOL_CALLS) {
    throw new ApiError(status, '工具调用格式无效');
  }
  const callKeys = allowIndex ? ['id', 'type', 'function', 'index'] : ['id', 'type', 'function'];
  return list.map(call => {
    if (!isPlainObject(call) || !onlyKeys(call, callKeys) ||
        typeof call.id !== 'string' || !NAME_PATTERN.test(call.id) || call.type !== 'function' ||
        !isPlainObject(call.function) || !onlyKeys(call.function, ['name', 'arguments']) ||
        typeof call.function.name !== 'string' || !NAME_PATTERN.test(call.function.name) ||
        typeof call.function.arguments !== 'string' ||
        Buffer.byteLength(call.function.arguments) > MAX_ARGUMENT_BYTES) {
      throw new ApiError(status, '工具调用格式无效');
    }
    // index 是上游流式序号元数据，校验后不向下游透传。
    if (allowIndex && 'index' in call &&
        (!Number.isSafeInteger(call.index) || call.index < 0)) {
      throw new ApiError(status, '工具调用格式无效');
    }
    return {
      id: call.id,
      type: 'function',
      function: { name: call.function.name, arguments: call.function.arguments },
    };
  });
}

function validateMessage(message, index) {
  if (!isPlainObject(message) || !onlyKeys(message, MESSAGE_KEYS) ||
      typeof message.role !== 'string' || !ROLES.has(message.role) ||
      !Object.prototype.hasOwnProperty.call(message, 'content')) {
    throw new ApiError(400, `第 ${index + 1} 条消息格式无效`);
  }
  // content 为 null 表示助手只返回工具调用。
  if (message.content !== null && typeof message.content !== 'string') {
    throw new ApiError(400, `第 ${index + 1} 条消息内容无效`);
  }
  if (typeof message.content === 'string' && Buffer.byteLength(message.content) > MAX_MESSAGE_BYTES) {
    throw new ApiError(413, `第 ${index + 1} 条消息超过 256 KiB 限额`);
  }
  // 思考内容回传：只有助手消息可以带，值必须是字符串。
  if ('reasoning_content' in message &&
      (message.role !== 'assistant' || typeof message.reasoning_content !== 'string')) {
    throw new ApiError(400, `第 ${index + 1} 条消息思考内容无效`);
  }
  if (typeof message.reasoning_content === 'string' &&
      Buffer.byteLength(message.reasoning_content) > MAX_REASONING_BYTES) {
    throw new ApiError(413, `第 ${index + 1} 条消息思考内容超过 256 KiB 限额`);
  }
  const canonical = { role: message.role, content: message.content };
  if (message.role === 'tool') {
    if (typeof message.content !== 'string' ||
        typeof message.tool_call_id !== 'string' || !NAME_PATTERN.test(message.tool_call_id) ||
        'tool_calls' in message) {
      throw new ApiError(400, '工具结果消息必须带 tool_call_id 且不能包含 tool_calls');
    }
    canonical.tool_call_id = message.tool_call_id;
    return canonical;
  }
  if ('tool_call_id' in message) throw new ApiError(400, '只有工具结果消息可以带 tool_call_id');
  if (message.role === 'assistant') {
    if ('reasoning_content' in message) canonical.reasoning_content = message.reasoning_content;
    if (typeof message.content === 'string' && !message.content && !('tool_calls' in message)) {
      throw new ApiError(400, '助手消息内容为空');
    }
    if ('tool_calls' in message) {
      canonical.tool_calls = validateToolCalls(message.tool_calls, 400);
      if (message.content === null && !canonical.tool_calls.length) {
        throw new ApiError(400, '助手消息缺少内容');
      }
    } else if (message.content === null || !message.content) {
      throw new ApiError(400, '助手消息内容为空');
    }
    return canonical;
  }
  if (typeof message.content !== 'string' || !message.content) {
    throw new ApiError(400, '消息内容为空');
  }
  return canonical;
}

function validateTools(tools) {
  if (tools === undefined) return undefined;
  if (!Array.isArray(tools) || tools.length < 1 || tools.length > MAX_TOOLS) {
    throw new ApiError(400, '工具定义数量无效');
  }
  const names = new Set();
  const canonical = tools.map(tool => {
    if (!isPlainObject(tool) || !onlyKeys(tool, ['type', 'function']) || tool.type !== 'function' ||
        !isPlainObject(tool.function) ||
        !onlyKeys(tool.function, ['name', 'description', 'parameters']) ||
        typeof tool.function.name !== 'string' || !NAME_PATTERN.test(tool.function.name) ||
        names.has(tool.function.name)) {
      throw new ApiError(400, '工具定义格式无效');
    }
    names.add(tool.function.name);
    const result = { type: 'function', function: { name: tool.function.name } };
    if ('description' in tool.function) {
      if (typeof tool.function.description !== 'string' ||
          Buffer.byteLength(tool.function.description) > 8192) {
        throw new ApiError(400, '工具描述无效');
      }
      result.function.description = tool.function.description;
    }
    if ('parameters' in tool.function) {
      if (!isPlainObject(tool.function.parameters) ||
          Buffer.byteLength(JSON.stringify(tool.function.parameters)) > 16384) {
        throw new ApiError(400, '工具参数定义无效');
      }
      result.function.parameters = tool.function.parameters;
    }
    return result;
  });
  if (Buffer.byteLength(JSON.stringify(canonical)) > MAX_TOOLS_BYTES) {
    throw new ApiError(413, '工具定义超过 64 KiB 限额');
  }
  return canonical;
}

function validateRequest(value) {
  if (!isPlainObject(value) || !onlyKeys(value, ['messages', 'tools', 'model', 'reasoning_effort']) ||
      !Array.isArray(value.messages) || value.messages.length < 1 || value.messages.length > MAX_MESSAGES) {
    throw new ApiError(400, 'AI 请求无效或消息数量超过 100 条');
  }
  const messages = value.messages.map(validateMessage);
  const tools = validateTools(value.tools);
  if ('model' in value && !validModelId(value.model)) {
    throw new ApiError(400, 'AI 模型 ID 无效');
  }
  if ('reasoning_effort' in value && !reasoningEfforts().includes(value.reasoning_effort)) {
    throw new ApiError(400, '推理强度参数不可用');
  }
  const request = { messages, ...(tools === undefined ? {} : { tools }),
    ...('model' in value ? { model: value.model } : {}),
    ...('reasoning_effort' in value ? { reasoning_effort: value.reasoning_effort } : {}) };
  const serialized = JSON.stringify(request);
  if (Buffer.byteLength(serialized) > MAX_REQUEST_BYTES) {
    throw new ApiError(413, 'AI 请求超过 512 KiB 限额');
  }
  return request;
}

// 每用户限流和并发，另设全服务在途上限保护小主机。
const active = new Map();
const windows = new Map();
let inflight = 0;

setInterval(() => {
  const cutoff = Date.now() - RATE_WINDOW_MS;
  for (const [userId, timestamps] of windows) {
    if (!timestamps.some(value => value > cutoff)) windows.delete(userId);
  }
}, RATE_WINDOW_MS).unref();

function admit(userId) {
  const { rate, concurrency, maxInflight } = limits();
  const now = Date.now();
  if (inflight >= maxInflight) throw new ApiError(503, 'AI 服务繁忙，请稍后再试');
  if ((active.get(userId) || 0) >= concurrency) {
    throw new ApiError(429, '已有 AI 请求正在处理，请稍后重试');
  }
  if (!windows.has(userId) && windows.size >= 10000) {
    throw new ApiError(429, 'AI 请求过于频繁，请稍后再试');
  }
  const recent = (windows.get(userId) || []).filter(time => now - time < RATE_WINDOW_MS);
  if (recent.length >= rate) {
    windows.set(userId, recent);
    throw new ApiError(429, 'AI 请求过于频繁，请稍后再试');
  }
  recent.push(now);
  windows.set(userId, recent);
  active.set(userId, (active.get(userId) || 0) + 1);
  inflight += 1;
}

function release(userId) {
  const next = (active.get(userId) || 0) - 1;
  if (next > 0) active.set(userId, next);
  else active.delete(userId);
  inflight = Math.max(0, inflight - 1);
}

function upstreamError(status) {
  if (status === 429) return new ApiError(429, 'AI 请求过于频繁，请稍后再试');
  if (status === 401 || status === 403) return new ApiError(502, 'AI 服务凭据无效');
  if (status === 413) return new ApiError(413, 'AI 请求超过上游限额');
  if (status >= 500) return new ApiError(503, 'AI 服务暂不可用，请稍后重试');
  return new ApiError(502, 'AI 服务拒绝了请求');
}

async function boundedJson(response) {
  if (!response.body) throw new ApiError(502, 'AI 服务响应无效');
  const chunks = [];
  let bytes = 0;
  for await (const chunk of response.body) {
    bytes += chunk.length;
    if (bytes > MAX_RESPONSE_BYTES) throw new ApiError(502, 'AI 服务响应超过 2 MiB 限额');
    chunks.push(Buffer.from(chunk));
  }
  try {
    return JSON.parse(Buffer.concat(chunks, bytes).toString('utf8'));
  } catch {
    throw new ApiError(502, 'AI 服务响应无效');
  }
}

let modelsCache = null;

function modelList(data) {
  if (!isPlainObject(data) || !Array.isArray(data.data) || data.data.length > MAX_MODELS) {
    throw new ApiError(502, 'AI 模型列表格式无效');
  }
  const seen = new Set();
  const models = [];
  const efforts = reasoningEfforts();
  for (const entry of data.data) {
    if (!isPlainObject(entry) || !validModelId(entry.id)) {
      throw new ApiError(502, 'AI 模型列表格式无效');
    }
    if (seen.has(entry.id)) continue;
    seen.add(entry.id);
    const model = { id: entry.id, object: 'model' };
    if (Number.isSafeInteger(entry.created) && entry.created >= 0) model.created = entry.created;
    if (typeof entry.owned_by === 'string' && entry.owned_by.length <= 256 &&
        !/[\x00-\x1f\x7f]/.test(entry.owned_by)) model.owned_by = entry.owned_by;
    // 运维开启时列出可选推理强度，客户端据此显示选择器。
    if (efforts.length > 0) model.reasoning_efforts = efforts;
    models.push(model);
  }
  return { object: 'list', data: models };
}

async function fetchModels(config, signal, requestId) {
  // Bind cached data to both endpoint and credential; never reuse another key's catalog.
  if (modelsCache?.endpoint === config.modelsEndpoint && modelsCache.key === config.key &&
      modelsCache.expiresAt > Date.now()) return modelsCache.data;
  const response = await fetch(config.modelsEndpoint, {
    method: 'GET',
    redirect: 'error',
    signal,
    headers: { authorization: `Bearer ${config.key}`, accept: 'application/json',
      ...(requestId ? { 'X-Request-Id': requestId } : {}) },
  });
  if (!response.ok) {
    try { await response.body?.cancel(); } catch (_) { /* Ignore cancellation failures. */ }
    throw upstreamError(response.status);
  }
  const data = modelList(await boundedJson(response));
  signal.throwIfAborted();
  modelsCache = { endpoint: config.modelsEndpoint, key: config.key,
    expiresAt: Date.now() + MODELS_CACHE_MS, data };
  return data;
}

function usageData(value) {
  if (!isPlainObject(value)) return undefined;
  const usage = {};
  for (const key of ['prompt_tokens', 'completion_tokens', 'total_tokens']) {
    const number = value[key];
    if (number === undefined) continue;
    if (!Number.isInteger(number) || number < 0) return undefined;
    usage[key] = number;
  }
  return Object.keys(usage).length ? usage : undefined;
}

function nonNegativeInt(value) {
  return Number.isInteger(value) && value >= 0 ? value : undefined;
}

// Captures internal usage details (including cached input tokens) without altering client-facing usageData().
function internalUsageData(value) {
  if (!isPlainObject(value)) return undefined;
  const inputTokens = nonNegativeInt(value.prompt_tokens);
  const outputTokens = nonNegativeInt(value.completion_tokens);
  if (inputTokens === undefined && outputTokens === undefined) return undefined;
  const rawCached =
    nonNegativeInt(value.prompt_tokens_details?.cached_tokens) ??
    nonNegativeInt(value.prompt_cache_hit_tokens) ??
    nonNegativeInt(value.cache_read_input_tokens) ??
    0;
  const safeInput = inputTokens ?? 0;
  return {
    inputTokens: safeInput,
    cachedInputTokens: Math.min(rawCached, safeInput),
    outputTokens: outputTokens ?? 0,
  };
}

function estimateTokensFromBytes(bytes) {
  return bytes > 0 ? Math.ceil(bytes / 3) : 0;
}

function estimateResultOutputBytes(result) {
  let bytes = 0;
  if (typeof result?.message?.content === 'string') {
    bytes += Buffer.byteLength(result.message.content);
  }
  if (typeof result?.message?.reasoning_content === 'string') {
    bytes += Buffer.byteLength(result.message.reasoning_content);
  }
  if (Array.isArray(result?.message?.tool_calls)) {
    bytes += Buffer.byteLength(JSON.stringify(result.message.tool_calls));
  }
  return bytes;
}

async function beginQuotaHold({ config, context, model, requestPayload }) {
  const requestJsonBytes = Buffer.byteLength(JSON.stringify(requestPayload));
  const estimatedInputTokens = Math.ceil(requestJsonBytes / 3);
  if (!quotaService.isEnabled()) {
    return {
      enabled: false,
      maxTokens: config.maxOutputTokens,
      estimatedInputTokens,
    };
  }
  const requestKey = context.req?.requestId || crypto.randomUUID();
  const userId = context.req.userId;
  await quotaOutbox.recordStarted({
    requestKey,
    userId,
    operation: 'ai.chat',
    model,
    inputTokens: estimatedInputTokens,
  });

  let holdResult;
  try {
    holdResult = await quotaService.hold({
      requestKey,
      userId,
      operation: 'ai.chat',
      model,
      estimate: { inputTokens: estimatedInputTokens, maxOutputTokens: config.maxOutputTokens },
      requestId: context.req?.requestId || requestKey,
    });
  } catch (err) {
    if (err instanceof ApiError && (err.status === 402 || err.status === 403)) {
      await quotaOutbox.markCancelled(requestKey);
      throw err;
    }
    if (err instanceof ApiError && err.quotaTimedOut) {
      await quotaOutbox.enqueueSettlement({
        requestKey,
        userId,
        holdId: null,
        kind: 'ai.release_by_request',
        payload: { model, reason: 'hold_timeout', outcome: 'our_failure' },
      });
      await quotaOutbox.deliverByRequestKey(requestKey);
      throw err;
    }
    if (err instanceof ApiError && err.quotaConnectionError) {
      await quotaOutbox.markCancelled(requestKey);
      throw err;
    }
    await quotaOutbox.enqueueSettlement({
      requestKey,
      userId,
      holdId: null,
      kind: 'ai.release_by_request',
      payload: { model, reason: 'hold_unavailable', outcome: 'our_failure' },
    });
    await quotaOutbox.deliverByRequestKey(requestKey);
    throw err;
  }

  if (holdResult.holdId) {
    await quotaOutbox.attachHold(requestKey, holdResult.holdId);
  }
  const maxTokens = holdResult.maxOutputTokens
    ? Math.min(config.maxOutputTokens, holdResult.maxOutputTokens)
    : config.maxOutputTokens;
  return {
    enabled: true,
    requestKey,
    userId,
    model,
    holdId: holdResult.holdId,
    maxTokens,
    estimatedInputTokens,
  };
}

async function finishQuotaHold(quota, { kind, payload }) {
  if (!quota || !quota.enabled) return;
  await quotaOutbox.enqueueSettlement({
    requestKey: quota.requestKey,
    userId: quota.userId,
    holdId: quota.holdId,
    kind,
    payload: { model: quota.model, ...payload },
  });
  await quotaOutbox.deliverByRequestKey(quota.requestKey);
}

function resultData(data, model) {
  if (!isPlainObject(data) || !Array.isArray(data.choices) ||
      data.choices.length < 1 || data.choices.length > 8) {
    throw new ApiError(502, 'AI 服务响应无效');
  }
  const message = data.choices[0]?.message;
  if (!isPlainObject(message) || message.role !== 'assistant') {
    throw new ApiError(502, 'AI 服务响应无效');
  }
  const content = message.content === undefined ? null : message.content;
  if (content !== null && typeof content !== 'string') throw new ApiError(502, 'AI 服务响应无效');
  if (typeof content === 'string' && Buffer.byteLength(content) > MAX_RESPONSE_TEXT) {
    throw new ApiError(502, 'AI 服务响应内容超过 512 KiB 限额');
  }
  let toolCalls;
  // 官方契约把 tool_calls 声明为可选列表。null 与 [] 表示本轮无调用。
  if (message.tool_calls !== undefined && message.tool_calls !== null) {
    if (!Array.isArray(message.tool_calls)) throw new ApiError(502, 'AI 服务响应无效');
    if (message.tool_calls.length > 0) {
      toolCalls = validateToolCalls(message.tool_calls, 502, { allowIndex: true });
    }
  }
  // 思考内容是可选的已知字段，只允许字符串，且不透传其他上游元数据。
  const reasoning = message.reasoning_content;
  if (reasoning !== undefined && reasoning !== null) {
    if (typeof reasoning !== 'string') throw new ApiError(502, 'AI 服务响应无效');
    if (Buffer.byteLength(reasoning) > MAX_REASONING_TEXT) {
      throw new ApiError(502, 'AI 服务思考内容超过 512 KiB 限额');
    }
  }
  // 无工具调用时必须有非空文本，否则客户端无法渲染这一轮。
  if (!toolCalls && !content) throw new ApiError(502, 'AI 服务响应无效');
  const result = {
    // 客户端据此显示“内容由 AI 生成”标识（2026-11 整改任务书 §3-W3）。
    aiGenerated: true,
    model,
    message: {
      role: 'assistant',
      content,
      ...(toolCalls === undefined ? {} : { tool_calls: toolCalls }),
      // 空字符串不写入，旧客户端的响应结构保持不变。
      ...(reasoning ? { reasoning_content: reasoning } : {}),
    },
  };
  const usage = usageData(data.usage);
  if (usage) result.usage = usage;
  return result;
}

async function withRequest(config, { req, res, phase }, operation) {
  if (!req || typeof req.userId !== 'string') throw new ApiError(401, '未登录或登录已过期');
  admit(req.userId);

  const started = Date.now();
  const controller = new AbortController();
  const timing = { timedOut: false, timer: null };
  // 首字节用 timeoutMs。流式回合拿到上游响应后改用空闲计时和总时长计时。
  const arm = ms => {
    clearTimeout(timing.timer);
    timing.timer = setTimeout(() => { timing.timedOut = true; controller.abort(); }, ms);
  };
  const clock = { arm, expire() { timing.timedOut = true; controller.abort(); } };
  arm(config.timeoutMs);
  const disconnect = () => controller.abort();
  if (req) req.once('aborted', disconnect);
  if (res) res.once('close', disconnect);
  if (req?.aborted || res?.destroyed) controller.abort();

  try {
    controller.signal.throwIfAborted();
    return await operation(controller.signal, clock);
  } catch (error) {
    if (error instanceof ApiError) throw error;
    const aborted = controller.signal.aborted;
    log('ai.dispatch_failed', {
      ...(phase ? { phase } : {}),
      errorType: error.name,
      networkCode: error.cause?.code,
      aborted,
      timedOut: timing.timedOut,
      durationMs: Date.now() - started,
    }, 'error');
    if (aborted) {
      throw new ApiError(timing.timedOut ? 504 : 499,
        timing.timedOut ? 'AI 请求超时，请稍后重试' : 'AI 请求已取消');
    }
    throw new ApiError(503, '无法连接 AI 服务');
  } finally {
    clearTimeout(timing.timer);
    req?.off('aborted', disconnect);
    res?.off('close', disconnect);
    release(req.userId);
  }
}

async function models(context = {}) {
  const config = configuration();
  stage('ai.models');
  return withRequest(config, context, signal => fetchModels(config, signal, context.req.requestId));
}

async function chat(body, context = {}) {
  const config = configuration();
  const request = validateRequest(body);
  stage('ai.dispatch');
  return withRequest(config, context, async signal => {
    const catalog = await fetchModels(config, signal, context.req.requestId);
    // Old clients omit model. Use the upstream order without a provider-specific name.
    const model = request.model ?? catalog.data[0]?.id;
    if (!model) throw new ApiError(503, 'AI 服务没有可用模型');
    if (!catalog.data.some(entry => entry.id === model)) {
      throw new ApiError(400, '所选 AI 模型不可用，请刷新模型列表');
    }
    const basePayload = {
      model,
      messages: request.messages,
      ...(request.tools === undefined ? {} : { tools: request.tools }),
      ...(request.reasoning_effort === undefined ? {} :
        { reasoning_effort: request.reasoning_effort }),
    };
    const quota = await beginQuotaHold({ config, context, model, requestPayload: basePayload });
    const started = Date.now();
    let response;
    try {
      response = await fetch(config.endpoint, {
        method: 'POST',
        redirect: 'error',
        signal,
        headers: {
          authorization: `Bearer ${config.key}`,
          'content-type': 'application/json',
          accept: 'application/json',
          ...(context.req.requestId ? { 'X-Request-Id': context.req.requestId } : {}),
        },
        body: JSON.stringify({ ...basePayload, max_tokens: quota.maxTokens }),
      });
    } catch (err) {
      await finishQuotaHold(quota, {
        kind: quota.holdId ? 'ai.release' : 'ai.release_by_request',
        payload: { reason: 'upstream_connect_error', outcome: 'upstream_error' },
      });
      throw err;
    }
    log('ai.response', { status: response.status, model, messages: request.messages.length,
      tools: request.tools?.length || 0, durationMs: Date.now() - started });
    if (!response.ok) {
      try { await response.body?.cancel(); } catch (_) { /* 忽略取消失败 */ }
      await finishQuotaHold(quota, {
        kind: quota.holdId ? 'ai.release' : 'ai.release_by_request',
        payload: { reason: `upstream_http_${response.status}`, outcome: 'upstream_error' },
      });
      throw upstreamError(response.status);
    }
    let rawData;
    let result;
    try {
      rawData = await boundedJson(response);
      result = resultData(rawData, model);
    } catch (err) {
      await finishQuotaHold(quota, {
        kind: quota.holdId ? 'ai.release' : 'ai.release_by_request',
        payload: { reason: 'response_validation_failed', outcome: 'our_failure' },
      });
      throw err;
    }
    const internalUsage = internalUsageData(rawData.usage);
    if (internalUsage) {
      await finishQuotaHold(quota, {
        kind: 'ai.settle',
        payload: { outcome: 'completed', source: 'upstream', usage: internalUsage },
      });
    } else {
      const outputBytes = estimateResultOutputBytes(result);
      await finishQuotaHold(quota, {
        kind: 'ai.settle',
        payload: {
          outcome: 'completed',
          source: 'estimated',
          usage: {
            inputTokens: quota.estimatedInputTokens,
            cachedInputTokens: 0,
            outputTokens: estimateTokensFromBytes(outputBytes),
          },
        },
      });
    }
    return result;
  });
}

// 解析上游 SSE：按行读，只处理 data: 行。
// 增量边收边发。工具调用按 index 拼接。结束后再用 resultData 的规则生成权威结果。
async function consumeStream(response, { emit, clock, idleMs, model, tracker = {} }) {
  const decoder = new StringDecoder('utf8');
  let pending = '';
  let bytes = 0;
  let done = false;
  let content = '';
  let reasoning = '';
  let usage;
  const calls = new Map();
  tracker.internalUsage = null;
  tracker.outputBytes = 0;
  tracker.validationFailed = false;

  const acceptCalls = async list => {
    if (!Array.isArray(list)) throw new ApiError(502, 'AI 服务响应无效');
    for (const call of list) {
      if (!isPlainObject(call) || !Number.isSafeInteger(call.index) || call.index < 0) {
        throw new ApiError(502, 'AI 服务响应无效');
      }
      let entry = calls.get(call.index);
      if (!entry) {
        if (calls.size >= MAX_TOOL_CALLS) throw new ApiError(502, '工具调用格式无效');
        entry = { index: call.index, id: undefined, name: undefined, arguments: '', announced: false };
        calls.set(call.index, entry);
      }
      if (call.id !== undefined) {
        if (typeof call.id !== 'string') throw new ApiError(502, 'AI 服务响应无效');
        entry.id = call.id;
      }
      if (call.type !== undefined && call.type !== 'function') {
        throw new ApiError(502, 'AI 服务响应无效');
      }
      if (call.function !== undefined) {
        if (!isPlainObject(call.function)) throw new ApiError(502, 'AI 服务响应无效');
        if (call.function.name !== undefined) {
          if (typeof call.function.name !== 'string') throw new ApiError(502, 'AI 服务响应无效');
          if (call.function.name) {
            entry.name = call.function.name;
            tracker.outputBytes += Buffer.byteLength(call.function.name);
          }
        }
        if (call.function.arguments !== undefined) {
          if (typeof call.function.arguments !== 'string') {
            throw new ApiError(502, 'AI 服务响应无效');
          }
          entry.arguments += call.function.arguments;
          tracker.outputBytes += Buffer.byteLength(call.function.arguments);
          if (Buffer.byteLength(entry.arguments) > MAX_ARGUMENT_BYTES) {
            throw new ApiError(502, '工具调用格式无效');
          }
        }
      }
      // 某个调用第一次出现名字时通知界面一次，后续参数增量不再重复发。
      if (!entry.announced && entry.name) {
        entry.announced = true;
        await emit({ type: 'tool_call', index: entry.index, name: entry.name });
      }
    }
  };

  const acceptLine = async line => {
    // DeepSeek 的 keep-alive 是冒号开头的注释行，不产生事件。
    if (line.startsWith(':') || !line.startsWith('data:')) return;
    const payload = line.slice(5).trim();
    if (!payload) return;
    if (payload === '[DONE]') { done = true; return; }
    let data;
    try { data = JSON.parse(payload); } catch { throw new ApiError(502, 'AI 服务响应无效'); }
    if (!isPlainObject(data)) throw new ApiError(502, 'AI 服务响应无效');
    // 上游在流中返回错误时只写统一文案，不透传上游正文。
    if (data.error !== undefined && data.error !== null) {
      throw new ApiError(502, 'AI 服务拒绝了请求');
    }
    const chunkUsage = usageData(data.usage);
    if (chunkUsage) usage = chunkUsage;
    const chunkInternalUsage = internalUsageData(data.usage);
    if (chunkInternalUsage) tracker.internalUsage = chunkInternalUsage;
    if (!Array.isArray(data.choices)) throw new ApiError(502, 'AI 服务响应无效');
    // 用量分片的 choices 是空列表。
    const delta = data.choices[0]?.delta;
    if (delta === undefined) return;
    if (!isPlainObject(delta)) throw new ApiError(502, 'AI 服务响应无效');
    const reasoningPart = delta.reasoning_content ?? delta.reasoning;
    if (reasoningPart !== undefined && reasoningPart !== null) {
      if (typeof reasoningPart !== 'string') throw new ApiError(502, 'AI 服务响应无效');
      if (reasoningPart) {
        reasoning += reasoningPart;
        tracker.outputBytes += Buffer.byteLength(reasoningPart);
        if (Buffer.byteLength(reasoning) > MAX_REASONING_TEXT) {
          throw new ApiError(502, 'AI 服务思考内容超过 512 KiB 限额');
        }
        await emit({ type: 'reasoning', text: reasoningPart });
      }
    }
    if (delta.content !== undefined && delta.content !== null) {
      if (typeof delta.content !== 'string') throw new ApiError(502, 'AI 服务响应无效');
      if (delta.content) {
        content += delta.content;
        tracker.outputBytes += Buffer.byteLength(delta.content);
        if (Buffer.byteLength(content) > MAX_RESPONSE_TEXT) {
          throw new ApiError(502, 'AI 服务响应内容超过 512 KiB 限额');
        }
        await emit({ type: 'content', text: delta.content });
      }
    }
    if (delta.tool_calls !== undefined && delta.tool_calls !== null) {
      await acceptCalls(delta.tool_calls);
    }
  };

  for await (const chunk of response.body) {
    bytes += chunk.length;
    if (bytes > MAX_STREAM_BYTES) throw new ApiError(502, 'AI 服务响应超过 4 MiB 限额');
    // 任何字节到达都重置空闲计时，注释行也算。
    clock.arm(idleMs);
    pending += decoder.write(Buffer.from(chunk));
    let newline;
    while ((newline = pending.indexOf('\n')) !== -1) {
      const line = pending.slice(0, newline).replace(/\r$/, '');
      pending = pending.slice(newline + 1);
      if (Buffer.byteLength(line) > MAX_LINE_BYTES) {
        throw new ApiError(502, 'AI 服务事件行超过 1 MiB 限额');
      }
      await acceptLine(line);
      if (done) break;
    }
    if (done) break;
    if (Buffer.byteLength(pending) > MAX_LINE_BYTES) {
      throw new ApiError(502, 'AI 服务事件行超过 1 MiB 限额');
    }
  }
  // 没有 [DONE] 说明上游提前断开，不回一个半成品结果。
  if (!done) throw new ApiError(502, 'AI 服务响应提前结束');

  const list = [...calls.values()]
    .sort((left, right) => left.index - right.index)
    .map(call => ({ id: call.id, type: 'function', index: call.index,
      function: { name: call.name, arguments: call.arguments } }));
  const message = { role: 'assistant', content: content === '' ? null : content };
  if (list.length) message.tool_calls = list;
  let result;
  try {
    result = resultData({ choices: [{ message }], ...(usage ? { usage } : {}) }, model);
  } catch (err) {
    tracker.validationFailed = true;
    throw err;
  }
  if (reasoning) result.message.reasoning_content = reasoning;
  await emit({ type: 'result', ...result });
  return result;
}

// 流式回合：把上游 SSE 组装成 NDJSON 事件。
// 响应头发出前的错误照旧抛出，发出后的错误由路由写成 error 事件。
async function chatStream(body, context = {}, emit) {
  const config = configuration();
  const request = validateRequest(body);
  stage('ai.stream');
  return withRequest(config, { ...context, phase: 'stream' }, async (signal, clock) => {
    const catalog = await fetchModels(config, signal, context.req.requestId);
    const model = request.model ?? catalog.data[0]?.id;
    if (!model) throw new ApiError(503, 'AI 服务没有可用模型');
    if (!catalog.data.some(entry => entry.id === model)) {
      throw new ApiError(400, '所选 AI 模型不可用，请刷新模型列表');
    }
    const basePayload = {
      model,
      messages: request.messages,
      ...(request.tools === undefined ? {} : { tools: request.tools }),
      ...(request.reasoning_effort === undefined ? {} :
        { reasoning_effort: request.reasoning_effort }),
      stream: true,
      stream_options: { include_usage: true },
    };
    const quota = await beginQuotaHold({ config, context, model, requestPayload: basePayload });
    const started = Date.now();
    let response;
    try {
      response = await fetch(config.endpoint, {
        method: 'POST',
        redirect: 'error',
        signal,
        headers: {
          authorization: `Bearer ${config.key}`,
          'content-type': 'application/json',
          accept: 'text/event-stream',
          ...(context.req.requestId ? { 'X-Request-Id': context.req.requestId } : {}),
        },
        body: JSON.stringify({ ...basePayload, max_tokens: quota.maxTokens }),
      });
    } catch (err) {
      await finishQuotaHold(quota, {
        kind: quota.holdId ? 'ai.release' : 'ai.release_by_request',
        payload: { reason: 'upstream_connect_error', outcome: 'upstream_error' },
      });
      throw err;
    }
    log('ai.response', { status: response.status, model, messages: request.messages.length,
      tools: request.tools?.length || 0, stream: true, durationMs: Date.now() - started });
    if (!response.ok) {
      try { await response.body?.cancel(); } catch (_) { /* 忽略取消失败 */ }
      await finishQuotaHold(quota, {
        kind: quota.holdId ? 'ai.release' : 'ai.release_by_request',
        payload: { reason: `upstream_http_${response.status}`, outcome: 'upstream_error' },
      });
      throw upstreamError(response.status);
    }
    if (!response.body) {
      await finishQuotaHold(quota, {
        kind: quota.holdId ? 'ai.release' : 'ai.release_by_request',
        payload: { reason: 'response_body_missing', outcome: 'our_failure' },
      });
      throw new ApiError(502, 'AI 服务响应无效');
    }
    // 上游响应到达后首字节计时结束，换成空闲计时，另起总时长计时。
    clock.arm(config.streamIdleMs);
    const total = setTimeout(() => clock.expire(), config.streamMaxMs);
    const tracker = { internalUsage: null, outputBytes: 0, validationFailed: false };
    try {
      await emit({ type: 'start', model, aiGenerated: true });
      const result = await consumeStream(response, { emit, clock, idleMs: config.streamIdleMs, model, tracker });
      if (tracker.internalUsage) {
        await finishQuotaHold(quota, {
          kind: 'ai.settle',
          payload: { outcome: 'completed', source: 'upstream', usage: tracker.internalUsage },
        });
      } else {
        await finishQuotaHold(quota, {
          kind: 'ai.settle',
          payload: {
            outcome: 'completed',
            source: 'estimated',
            usage: {
              inputTokens: quota.estimatedInputTokens,
              cachedInputTokens: 0,
              outputTokens: estimateTokensFromBytes(tracker.outputBytes),
            },
          },
        });
      }
      return result;
    } catch (error) {
      // 流中途失败记日志，不带正文、思考内容或密钥。
      if (error instanceof ApiError) {
        log('ai.dispatch_failed', { phase: 'stream', status: error.status,
          durationMs: Date.now() - started }, 'error');
      }
      if (tracker.validationFailed) {
        await finishQuotaHold(quota, {
          kind: quota.holdId ? 'ai.release' : 'ai.release_by_request',
          payload: { reason: 'response_validation_failed', outcome: 'our_failure' },
        });
      } else if (tracker.internalUsage) {
        await finishQuotaHold(quota, {
          kind: 'ai.settle',
          payload: { outcome: 'interrupted', source: 'upstream', usage: tracker.internalUsage },
        });
      } else {
        await finishQuotaHold(quota, {
          kind: 'ai.settle',
          payload: {
            outcome: 'interrupted',
            source: 'estimated',
            usage: {
              inputTokens: quota.estimatedInputTokens,
              cachedInputTokens: 0,
              outputTokens: estimateTokensFromBytes(tracker.outputBytes),
            },
          },
        });
      }
      throw error;
    } finally {
      clearTimeout(total);
    }
  });
}

function resetLimits() {
  active.clear();
  windows.clear();
  inflight = 0;
  modelsCache = null;
}

module.exports = {
  configuration,
  validateRequest,
  reasoningEfforts,
  models,
  chat,
  chatStream,
  _resetLimits: resetLimits,
};
