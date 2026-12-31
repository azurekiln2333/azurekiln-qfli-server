// Multi-device Relay registry store: user-scoped, non-secret metadata only.
// Raw pairing secrets and raw relay grant tokens are never persisted, returned, or logged.
const crypto = require('node:crypto');
const db = require('./db');
const { ApiError } = require('./gateway');
const { log } = require('./logging');

const MAX_DEVICES_PER_USER = 64;
const MAX_CAPABILITIES = 32;
const MAX_PREFERRED_PROJECTS = 100;
const MAX_METADATA_KEYS = 32;
const MAX_METADATA_JSON_BYTES = 4096;
const DEVICE_ID_PATTERN = /^[A-Za-z0-9._:@-]{1,128}$/;
const GRANT_TOKEN_PATTERN = /^qrg_[A-Za-z0-9_-]{20,}$/;
const SECRET_KEY_PATTERN = /(?:secret|token|grant|password|passwd|credential|apikey|api_key|private_key)/i;
const REACHABILITY_VALUES = new Set([
  'unknown',
  'connecting',
  'online',
  'offline',
  'authFailed',
  'disconnected',
]);

function stripControl(value) {
  return value.replace(/[\u0000-\u001f\u007f]/g, '').trim();
}

function cleanOptionalText(value, field, maxLen) {
  if (value === undefined) return undefined;
  if (value === null || value === '') return null;
  if (typeof value !== 'string') {
    throw new ApiError(400, `${field} 必须为字符串`, { errorKey: 'relay.device_invalid' });
  }
  const cleaned = stripControl(value);
  if (!cleaned) return null;
  if (GRANT_TOKEN_PATTERN.test(cleaned)) {
    throw new ApiError(400, `${field} 不能包含临时授权票据`, { errorKey: 'relay.device_secret_forbidden' });
  }
  return cleaned.slice(0, maxLen);
}

function cleanLabel(value) {
  if (value === undefined) return undefined;
  if (value === null) return '';
  if (typeof value !== 'string') {
    throw new ApiError(400, 'label 必须为字符串', { errorKey: 'relay.device_invalid' });
  }
  const cleaned = stripControl(value);
  if (GRANT_TOKEN_PATTERN.test(cleaned)) {
    throw new ApiError(400, 'label 不能包含临时授权票据', { errorKey: 'relay.device_secret_forbidden' });
  }
  return cleaned.slice(0, 128);
}

function cleanDeviceId(value, { allowGenerate = false } = {}) {
  if (value === undefined || value === null || value === '') {
    if (allowGenerate) return `rdev_${crypto.randomBytes(16).toString('hex')}`;
    return null;
  }
  if (typeof value !== 'string') {
    throw new ApiError(400, 'deviceId 必须为字符串', { errorKey: 'relay.device_invalid' });
  }
  const trimmed = value.trim();
  if (!DEVICE_ID_PATTERN.test(trimmed) || GRANT_TOKEN_PATTERN.test(trimmed)) {
    throw new ApiError(400, 'deviceId 格式无效', { errorKey: 'relay.device_invalid' });
  }
  return trimmed;
}

function cleanRelayUrl(value) {
  if (value === undefined) return undefined;
  if (value === null || value === '') return null;
  if (typeof value !== 'string') {
    throw new ApiError(400, 'relayUrl 必须为字符串', { errorKey: 'relay.device_invalid' });
  }
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (trimmed.length > 512) {
    throw new ApiError(400, 'relayUrl 长度超出限制', { errorKey: 'relay.device_invalid' });
  }
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new ApiError(400, 'relayUrl 必须是有效的 ws:// 或 wss:// 地址', { errorKey: 'relay.device_invalid' });
  }
  if (parsed.protocol !== 'ws:' && parsed.protocol !== 'wss:') {
    throw new ApiError(400, 'relayUrl 仅支持 ws:// 或 wss:// 协议', { errorKey: 'relay.device_invalid' });
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new ApiError(400, 'relayUrl 不能包含认证凭据或查询参数', { errorKey: 'relay.device_secret_forbidden' });
  }
  return `${parsed.protocol}//${parsed.host}${parsed.pathname}`.replace(/\/+$/, '');
}

function cleanReachability(value) {
  if (value === undefined) return undefined;
  if (value === null || value === '') return 'unknown';
  if (typeof value !== 'string' || !REACHABILITY_VALUES.has(value)) {
    throw new ApiError(400, 'reachability 状态值无效', { errorKey: 'relay.device_invalid' });
  }
  return value;
}

function cleanStringArray(value, field, maxItems, maxItemLen) {
  if (value === undefined) return undefined;
  if (value === null) return [];
  if (!Array.isArray(value)) {
    throw new ApiError(400, `${field} 必须为字符串数组`, { errorKey: 'relay.device_invalid' });
  }
  if (value.length > maxItems) {
    throw new ApiError(400, `${field} 数量超出限制（最多 ${maxItems} 项）`, { errorKey: 'relay.device_invalid' });
  }
  const seen = new Set();
  const out = [];
  for (const item of value) {
    if (typeof item !== 'string') {
      throw new ApiError(400, `${field} 元素必须为字符串`, { errorKey: 'relay.device_invalid' });
    }
    const cleaned = stripControl(item);
    if (!cleaned) continue;
    if (GRANT_TOKEN_PATTERN.test(cleaned)) {
      throw new ApiError(400, `${field} 不能包含临时授权票据`, { errorKey: 'relay.device_secret_forbidden' });
    }
    const bounded = cleaned.slice(0, maxItemLen);
    if (!seen.has(bounded)) {
      seen.add(bounded);
      out.push(bounded);
    }
  }
  return out;
}

function sanitizeMetadataValue(value, depth = 0) {
  if (depth > 3) return undefined;
  if (value === null || typeof value === 'boolean') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined;
  if (typeof value === 'string') {
    const cleaned = stripControl(value);
    if (GRANT_TOKEN_PATTERN.test(cleaned)) return undefined;
    return cleaned.slice(0, 256);
  }
  if (Array.isArray(value)) {
    const list = [];
    for (const item of value.slice(0, 32)) {
      const sanitized = sanitizeMetadataValue(item, depth + 1);
      if (sanitized !== undefined) list.push(sanitized);
    }
    return list;
  }
  if (typeof value === 'object') {
    const obj = {};
    let count = 0;
    for (const [k, v] of Object.entries(value)) {
      if (count >= MAX_METADATA_KEYS) break;
      const key = stripControl(String(k)).slice(0, 64);
      if (!key || SECRET_KEY_PATTERN.test(key)) continue;
      const sanitized = sanitizeMetadataValue(v, depth + 1);
      if (sanitized !== undefined) {
        obj[key] = sanitized;
        count += 1;
      }
    }
    return obj;
  }
  return undefined;
}

function cleanMetadata(value) {
  if (value === undefined) return undefined;
  if (value === null) return {};
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw new ApiError(400, 'metadata 必须为对象', { errorKey: 'relay.device_invalid' });
  }
  const sanitized = sanitizeMetadataValue(value, 0) || {};
  if (Buffer.byteLength(JSON.stringify(sanitized), 'utf8') > MAX_METADATA_JSON_BYTES) {
    throw new ApiError(400, 'metadata 体积超出限制', { errorKey: 'relay.device_invalid' });
  }
  return sanitized;
}

function cleanTimestamp(value, field) {
  if (value === undefined) return undefined;
  if (value === null || value === '') return null;
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value < 0) {
      throw new ApiError(400, `${field} 时间戳无效`, { errorKey: 'relay.device_invalid' });
    }
    return Math.floor(value);
  }
  if (typeof value === 'string') {
    const parsed = Date.parse(value);
    if (!Number.isFinite(parsed) || parsed < 0) {
      throw new ApiError(400, `${field} 时间格式无效`, { errorKey: 'relay.device_invalid' });
    }
    return Math.floor(parsed);
  }
  throw new ApiError(400, `${field} 时间格式无效`, { errorKey: 'relay.device_invalid' });
}

function parseJsonSafe(raw, fallback) {
  if (typeof raw !== 'string' || !raw) return fallback;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function toIsoOrNull(ms) {
  if (ms === null || ms === undefined) return null;
  const num = Number(ms);
  return Number.isFinite(num) ? new Date(num).toISOString() : null;
}

function formatDeviceRow(row) {
  return {
    deviceId: row.device_id,
    label: row.label || '',
    host: row.host || null,
    hostName: row.host_name || null,
    platform: row.platform || null,
    os: row.os || null,
    osVersion: row.os_version || null,
    relayUrl: row.relay_url || null,
    reachability: REACHABILITY_VALUES.has(row.reachability) ? row.reachability : 'unknown',
    capabilities: parseJsonSafe(row.capabilities_json, []),
    preferredProjects: parseJsonSafe(row.preferred_projects_json, []),
    metadata: parseJsonSafe(row.metadata_json, {}),
    lastSeenAt: toIsoOrNull(row.last_seen_at),
    createdAt: toIsoOrNull(row.created_at),
    updatedAt: toIsoOrNull(row.updated_at),
  };
}

function extractPatchFields(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new ApiError(400, '请求体必须为 JSON 对象', { errorKey: 'relay.device_invalid' });
  }
  const labelInput = body.label !== undefined ? body.label : body.name;
  const preferredInput = body.preferredProjects !== undefined ? body.preferredProjects : body.projectBindings;
  return {
    label: cleanLabel(labelInput),
    host: cleanOptionalText(body.host, 'host', 255),
    hostName: cleanOptionalText(body.hostName, 'hostName', 255),
    platform: cleanOptionalText(body.platform, 'platform', 64),
    os: cleanOptionalText(body.os, 'os', 64),
    osVersion: cleanOptionalText(body.osVersion, 'osVersion', 64),
    relayUrl: cleanRelayUrl(body.relayUrl),
    reachability: cleanReachability(body.reachability),
    capabilities: cleanStringArray(body.capabilities, 'capabilities', MAX_CAPABILITIES, 64),
    preferredProjects: cleanStringArray(preferredInput, 'preferredProjects', MAX_PREFERRED_PROJECTS, 128),
    metadata: cleanMetadata(body.metadata),
    lastSeenAt: cleanTimestamp(body.lastSeenAt, 'lastSeenAt'),
  };
}

async function listDevices(userId) {
  const rows = await db.prepare(
    `SELECT device_id, label, host, host_name, platform, os, os_version, relay_url,
            reachability, capabilities_json, preferred_projects_json, metadata_json,
            last_seen_at, created_at, updated_at
     FROM relay_devices
     WHERE user_id = ?
     ORDER BY updated_at DESC, device_id ASC`,
  ).all(userId);
  return rows.map(formatDeviceRow);
}

async function getDevice(userId, deviceId) {
  if (typeof deviceId !== 'string' || !DEVICE_ID_PATTERN.test(deviceId.trim())) return null;
  const row = await db.prepare(
    `SELECT device_id, label, host, host_name, platform, os, os_version, relay_url,
            reachability, capabilities_json, preferred_projects_json, metadata_json,
            last_seen_at, created_at, updated_at
     FROM relay_devices
     WHERE user_id = ? AND device_id = ?`,
  ).get(userId, deviceId.trim());
  return row ? formatDeviceRow(row) : null;
}

async function upsertDevice(userId, body) {
  const fields = extractPatchFields(body);
  const rawId = body?.deviceId !== undefined ? body.deviceId : body?.agentId;
  const deviceId = cleanDeviceId(rawId, { allowGenerate: true });
  const now = Date.now();

  const outcome = await db.transaction(async (tx) => {
    const existing = await tx.prepare(
      `SELECT device_id, label, host, host_name, platform, os, os_version, relay_url,
              reachability, capabilities_json, preferred_projects_json, metadata_json,
              last_seen_at, created_at, updated_at
       FROM relay_devices
       WHERE user_id = ? AND device_id = ?`,
    ).get(userId, deviceId);

    if (!existing) {
      const countRow = await tx.prepare(
        'SELECT COUNT(*) AS count FROM relay_devices WHERE user_id = ?',
      ).get(userId);
      if (Number(countRow?.count || 0) >= MAX_DEVICES_PER_USER) {
        throw new ApiError(409, `每个账号最多登记 ${MAX_DEVICES_PER_USER} 台设备`, {
          errorKey: 'relay.device_limit_reached',
        });
      }
      const next = {
        device_id: deviceId,
        label: fields.label ?? '',
        host: fields.host ?? null,
        host_name: fields.hostName ?? null,
        platform: fields.platform ?? null,
        os: fields.os ?? null,
        os_version: fields.osVersion ?? null,
        relay_url: fields.relayUrl ?? null,
        reachability: fields.reachability ?? 'unknown',
        capabilities_json: JSON.stringify(fields.capabilities ?? []),
        preferred_projects_json: JSON.stringify(fields.preferredProjects ?? []),
        metadata_json: JSON.stringify(fields.metadata ?? {}),
        last_seen_at: fields.lastSeenAt ?? null,
        created_at: now,
        updated_at: now,
      };
      await tx.prepare(
        `INSERT INTO relay_devices
         (user_id, device_id, label, host, host_name, platform, os, os_version, relay_url,
          reachability, capabilities_json, preferred_projects_json, metadata_json,
          last_seen_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        userId, next.device_id, next.label, next.host, next.host_name,
        next.platform, next.os, next.os_version, next.relay_url,
        next.reachability, next.capabilities_json, next.preferred_projects_json,
        next.metadata_json, next.last_seen_at, next.created_at, next.updated_at,
      );
      return { created: true, device: formatDeviceRow(next) };
    }

    const merged = {
      device_id: existing.device_id,
      label: fields.label !== undefined ? fields.label : existing.label,
      host: fields.host !== undefined ? fields.host : existing.host,
      host_name: fields.hostName !== undefined ? fields.hostName : existing.host_name,
      platform: fields.platform !== undefined ? fields.platform : existing.platform,
      os: fields.os !== undefined ? fields.os : existing.os,
      os_version: fields.osVersion !== undefined ? fields.osVersion : existing.os_version,
      relay_url: fields.relayUrl !== undefined ? fields.relayUrl : existing.relay_url,
      reachability: fields.reachability !== undefined ? fields.reachability : existing.reachability,
      capabilities_json: fields.capabilities !== undefined
        ? JSON.stringify(fields.capabilities) : existing.capabilities_json,
      preferred_projects_json: fields.preferredProjects !== undefined
        ? JSON.stringify(fields.preferredProjects) : existing.preferred_projects_json,
      metadata_json: fields.metadata !== undefined
        ? JSON.stringify(fields.metadata) : existing.metadata_json,
      last_seen_at: fields.lastSeenAt !== undefined ? fields.lastSeenAt : existing.last_seen_at,
      created_at: existing.created_at,
      updated_at: now,
    };

    await tx.prepare(
      `UPDATE relay_devices
       SET label = ?, host = ?, host_name = ?, platform = ?, os = ?, os_version = ?,
           relay_url = ?, reachability = ?, capabilities_json = ?,
           preferred_projects_json = ?, metadata_json = ?, last_seen_at = ?, updated_at = ?
       WHERE user_id = ? AND device_id = ?`,
    ).run(
      merged.label, merged.host, merged.host_name, merged.platform, merged.os, merged.os_version,
      merged.relay_url, merged.reachability, merged.capabilities_json,
      merged.preferred_projects_json, merged.metadata_json, merged.last_seen_at, merged.updated_at,
      userId, deviceId,
    );
    return { created: false, device: formatDeviceRow(merged) };
  });

  log('relay.device_upserted', {
    created: outcome.created,
    reachability: outcome.device.reachability,
    platform: outcome.device.platform || undefined,
  });
  return outcome;
}

async function patchDevice(userId, rawDeviceId, body) {
  if (typeof rawDeviceId !== 'string' || !DEVICE_ID_PATTERN.test(rawDeviceId.trim())) {
    throw new ApiError(404, '设备不存在', { errorKey: 'relay.device_not_found' });
  }
  const deviceId = rawDeviceId.trim();
  const fields = extractPatchFields(body);
  const now = Date.now();

  const updated = await db.transaction(async (tx) => {
    const existing = await tx.prepare(
      `SELECT device_id, label, host, host_name, platform, os, os_version, relay_url,
              reachability, capabilities_json, preferred_projects_json, metadata_json,
              last_seen_at, created_at, updated_at
       FROM relay_devices
       WHERE user_id = ? AND device_id = ?`,
    ).get(userId, deviceId);
    if (!existing) return null;

    const merged = {
      device_id: existing.device_id,
      label: fields.label !== undefined ? fields.label : existing.label,
      host: fields.host !== undefined ? fields.host : existing.host,
      host_name: fields.hostName !== undefined ? fields.hostName : existing.host_name,
      platform: fields.platform !== undefined ? fields.platform : existing.platform,
      os: fields.os !== undefined ? fields.os : existing.os,
      os_version: fields.osVersion !== undefined ? fields.osVersion : existing.os_version,
      relay_url: fields.relayUrl !== undefined ? fields.relayUrl : existing.relay_url,
      reachability: fields.reachability !== undefined ? fields.reachability : existing.reachability,
      capabilities_json: fields.capabilities !== undefined
        ? JSON.stringify(fields.capabilities) : existing.capabilities_json,
      preferred_projects_json: fields.preferredProjects !== undefined
        ? JSON.stringify(fields.preferredProjects) : existing.preferred_projects_json,
      metadata_json: fields.metadata !== undefined
        ? JSON.stringify(fields.metadata) : existing.metadata_json,
      last_seen_at: fields.lastSeenAt !== undefined ? fields.lastSeenAt : existing.last_seen_at,
      created_at: existing.created_at,
      updated_at: now,
    };

    await tx.prepare(
      `UPDATE relay_devices
       SET label = ?, host = ?, host_name = ?, platform = ?, os = ?, os_version = ?,
           relay_url = ?, reachability = ?, capabilities_json = ?,
           preferred_projects_json = ?, metadata_json = ?, last_seen_at = ?, updated_at = ?
       WHERE user_id = ? AND device_id = ?`,
    ).run(
      merged.label, merged.host, merged.host_name, merged.platform, merged.os, merged.os_version,
      merged.relay_url, merged.reachability, merged.capabilities_json,
      merged.preferred_projects_json, merged.metadata_json, merged.last_seen_at, merged.updated_at,
      userId, deviceId,
    );
    return formatDeviceRow(merged);
  });

  if (!updated) {
    throw new ApiError(404, '设备不存在', { errorKey: 'relay.device_not_found' });
  }
  log('relay.device_updated', {
    reachability: updated.reachability,
    platform: updated.platform || undefined,
  });
  return updated;
}

async function deleteDevice(userId, rawDeviceId) {
  if (typeof rawDeviceId !== 'string' || !DEVICE_ID_PATTERN.test(rawDeviceId.trim())) {
    throw new ApiError(404, '设备不存在', { errorKey: 'relay.device_not_found' });
  }
  const deviceId = rawDeviceId.trim();
  const result = await db.prepare(
    'DELETE FROM relay_devices WHERE user_id = ? AND device_id = ?',
  ).run(userId, deviceId);
  if (result.changes !== 1) {
    throw new ApiError(404, '设备不存在', { errorKey: 'relay.device_not_found' });
  }
  log('relay.device_deleted', { deleted: true });
  return { ok: true, deviceId };
}

module.exports = {
  MAX_DEVICES_PER_USER,
  REACHABILITY_VALUES,
  listDevices,
  getDevice,
  upsertDevice,
  patchDevice,
  deleteDevice,
};
