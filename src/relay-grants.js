// QFLI -> relay 的短期授权票据：60 秒、单次、只存哈希。
// 身份只来自已验证的 gateway_user_id；不把 QFLI JWT 交给 relay。
const crypto = require('node:crypto');
const db = require('./db');
const { ApiError } = require('./gateway');
const { log } = require('./logging');

const AUDIENCE = 'cloudterminal-relay';
const SCOPE = 'relay.connect';
const TTL_MS = 60 * 1000;
const USED_RETENTION_MS = 60 * 60 * 1000;
const RATE_WINDOW_MS = 60 * 1000;
const GRANT_PATTERN = /^qrg_[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/;

const mintWindows = new Map();
const introspectWindows = new Map();

function boundedInt(name, fallback, min, max) {
  const value = Number(process.env[name]);
  if (!Number.isInteger(value)) return fallback;
  return Math.min(max, Math.max(min, value));
}

function cleanEnv(name) {
  const value = process.env[name];
  return typeof value === 'string' ? value.trim() : '';
}

// 所有 relay 端点共用一份配置；缺任何一项都 fail closed。
function configuration() {
  const clientId = cleanEnv('QFLI_RELAY_CLIENT_ID');
  const clientSecret = cleanEnv('QFLI_RELAY_CLIENT_SECRET');
  if (!clientId) throw new ApiError(503, 'relay 授权服务未配置：QFLI_RELAY_CLIENT_ID');
  if (!clientSecret) throw new ApiError(503, 'relay 授权服务未配置：QFLI_RELAY_CLIENT_SECRET');

  const configuredIssuer = cleanEnv('QFLI_RELAY_ISSUER') || cleanEnv('PUBLIC_BASE_URL');
  if (!configuredIssuer) throw new ApiError(503, 'relay 授权服务未配置：QFLI_RELAY_ISSUER');
  let issuer;
  try {
    issuer = new URL(configuredIssuer).origin;
  } catch {
    throw new ApiError(503, 'relay 授权服务的 issuer 配置无效');
  }
  return { clientId, clientSecret, issuer };
}

function safeEqual(left, right) {
  const a = Buffer.from(String(left));
  const b = Buffer.from(String(right));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// 标准 Basic：base64(client-id:client-secret)。兼容 URI 编码的客户端凭据写法。
function parseBasic(header) {
  if (typeof header !== 'string' || header.length > 4096) return null;
  const match = /^Basic ([A-Za-z0-9+/]+={0,2})$/.exec(header);
  if (!match) return null;
  let decoded;
  try { decoded = Buffer.from(match[1], 'base64').toString('utf8'); } catch { return null; }
  const separator = decoded.indexOf(':');
  if (separator <= 0) return null;
  let clientId = decoded.slice(0, separator);
  let clientSecret = decoded.slice(separator + 1);
  try {
    if (clientId.includes('%')) clientId = decodeURIComponent(clientId);
    if (clientSecret.includes('%')) clientSecret = decodeURIComponent(clientSecret);
  } catch {
    return null;
  }
  return { clientId, clientSecret };
}

function authorizeClient(req, cfg) {
  const basic = parseBasic(req.headers.authorization);
  return Boolean(basic && safeEqual(basic.clientId, cfg.clientId) &&
    safeEqual(basic.clientSecret, cfg.clientSecret));
}

function audienceAndScope(body) {
  if (body?.audience !== AUDIENCE) {
    throw new ApiError(400, 'relay grant 的 audience 无效', { errorKey: 'relay.audience_invalid' });
  }
  if (body?.scope !== SCOPE) {
    throw new ApiError(400, 'relay grant 的 scope 无效', { errorKey: 'relay.scope_invalid' });
  }
}

function rateLimited(map, key, limit) {
  const now = Date.now();
  const recent = (map.get(key) || []).filter((time) => now - time < RATE_WINDOW_MS);
  if (recent.length >= limit) {
    map.set(key, recent);
    return true;
  }
  recent.push(now);
  map.set(key, recent);
  // 内存窗口不无限累积：超过上限时丢掉最早的一批键；跨实例限流由 relay 侧再做。
  if (map.size > 10_000) {
    for (const oldKey of map.keys()) {
      map.delete(oldKey);
      if (map.size <= 5_000) break;
    }
  }
  return false;
}

function allowMint(userId) {
  return !rateLimited(mintWindows, userId, boundedInt('QFLI_RELAY_GRANT_RATE_LIMIT', 10, 1, 120));
}

function allowIntrospect(clientId) {
  return !rateLimited(introspectWindows, clientId,
    boundedInt('QFLI_RELAY_INTROSPECT_RATE_LIMIT', 120, 1, 1200));
}

function resetLimits() {
  mintWindows.clear();
  introspectWindows.clear();
}

function grantFromBody(body) {
  if (typeof body?.grant === 'string') return body.grant;
  return typeof body?.token === 'string' ? body.token : '';
}

function validGrantFormat(grant) {
  return typeof grant === 'string' && GRANT_PATTERN.test(grant);
}

function hashGrant(grant) {
  return crypto.createHash('sha256').update(grant).digest('hex');
}

function displayName(claims) {
  for (const value of [claims?.nickname, claims?.name, claims?.preferred_username, claims?.username]) {
    if (typeof value !== 'string') continue;
    const name = value.replace(/[\u0000-\u001f\u007f]/g, '').trim();
    if (name) return name.slice(0, 128);
  }
  return '';
}

async function cleanupExpired(now) {
  // 只清子表，且独立事务提交；不要放进 mint/introspect 的事务里，
  // 否则会和 logout 删除父会话后的级联清理形成相反的加锁顺序。
  try {
    await db.prepare(
      'DELETE FROM relay_grants WHERE expires_at <= ? OR (used_at IS NOT NULL AND used_at <= ?)',
    ).run(now, now - USED_RETENTION_MS);
  } catch (err) {
    // 清理是尽力而为；真正的 INSERT/UPDATE 仍会在表不可用时失败并关闭放行。
    log('relay.grant_cleanup_failed', {
      errorType: err.name,
      code: /^[A-Z0-9_]{1,64}$/.test(String(err.code || '')) ? err.code : undefined,
    }, 'error');
  }
}

function isForeignKeyFailure(err) {
  return err?.code === 'ER_NO_REFERENCED_ROW_2' || err?.errno === 1452 ||
    err?.code === 'SQLITE_CONSTRAINT_FOREIGNKEY' ||
    /FOREIGN KEY constraint failed/i.test(String(err?.message || ''));
}

async function liveSession(userId, sessionId, gatewayUserId) {
  const live = await db.prepare(
    `SELECT u.id, u.gateway_user_id, s.expires_at
     FROM users u JOIN auth_sessions s ON s.user_id = u.id
     WHERE u.id = ? AND s.id = ?`,
  ).get(userId, sessionId);
  return Boolean(live && live.gateway_user_id &&
    live.gateway_user_id === gatewayUserId && Number(live.expires_at) > Date.now());
}

// 写入票据前再确认一次 users + auth_sessions 仍然存在，避免 authRequired 之后
// 发生注销/删除时把票据挂到不存在的会话上。
// MySQL 下 SELECT 与 INSERT 之间仍可能被 logout 抢占；FK 失败后回滚并复验，
// 会话已消失则映射为 401，而不是把外键异常暴露成 500。
async function mintGrant({ userId, sessionId, gatewayUserId, issuer, name }) {
  const grant = `qrg_${crypto.randomBytes(32).toString('base64url')}`;
  const grantHash = hashGrant(grant);
  const now = Date.now();
  const expiresAt = now + TTL_MS;
  await cleanupExpired(now);

  try {
    await db.transaction(async (tx) => {
      const live = await tx.prepare(
        `SELECT u.id, u.gateway_user_id, s.expires_at
         FROM users u JOIN auth_sessions s ON s.user_id = u.id
         WHERE u.id = ? AND s.id = ?`,
      ).get(userId, sessionId);
      if (!live || !live.gateway_user_id || live.gateway_user_id !== gatewayUserId ||
          Number(live.expires_at) <= now) {
        throw new ApiError(401, '登录已过期，请重新登录', { errorKey: 'auth.session_expired' });
      }
      await tx.prepare(
        `INSERT INTO relay_grants
         (grant_hash, user_id, session_id, issuer, audience, scope, name, expires_at, used_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)`,
      ).run(grantHash, userId, sessionId, issuer, AUDIENCE, SCOPE, name || '', expiresAt, now);
    });
  } catch (err) {
    if (!isForeignKeyFailure(err)) throw err;
    if (!await liveSession(userId, sessionId, gatewayUserId)) {
      throw new ApiError(401, '登录已过期，请重新登录', { errorKey: 'auth.session_expired' });
    }
    throw err;
  }

  return {
    grant,
    expires_at: new Date(expiresAt).toISOString(),
    audience: AUDIENCE,
  };
}

// 单次消费：先条件 UPDATE 抢占，再联查 session/user；并发请求只有一个 changes=1。
async function introspectGrant(grant) {
  if (!validGrantFormat(grant)) return null;
  const grantHash = hashGrant(grant);
  const now = Date.now();
  await cleanupExpired(now);

  return db.transaction(async (tx) => {
    const claimed = await tx.prepare(
      'UPDATE relay_grants SET used_at = ? WHERE grant_hash = ? AND used_at IS NULL AND expires_at > ?',
    ).run(now, grantHash, now);
    if (claimed.changes !== 1) return null;

    const row = await tx.prepare(
      `SELECT g.user_id, g.session_id, g.issuer, g.audience, g.scope, g.name, g.expires_at,
              s.user_id AS session_user_id, s.expires_at AS session_expires_at,
              u.id AS user_row_id, u.gateway_user_id
       FROM relay_grants g
       LEFT JOIN auth_sessions s ON s.id = g.session_id
       LEFT JOIN users u ON u.id = g.user_id
       WHERE g.grant_hash = ?`,
    ).get(grantHash);

    if (!row || row.audience !== AUDIENCE || row.scope !== SCOPE ||
        row.session_user_id !== row.user_id || row.user_row_id !== row.user_id ||
        !row.gateway_user_id || Number(row.session_expires_at) <= now ||
        Number(row.expires_at) <= now) {
      return null;
    }

    return {
      active: true,
      iss: row.issuer,
      sub: row.gateway_user_id,
      aud: [row.audience],
      scope: row.scope,
      exp: Math.floor(Number(row.expires_at) / 1000),
      name: row.name || '',
    };
  });
}

// 非破坏性配置探测：返回是否就绪及 issuer，不抛 503，不暴露密钥。
function safeConfiguration() {
  const clientId = cleanEnv('QFLI_RELAY_CLIENT_ID');
  const clientSecret = cleanEnv('QFLI_RELAY_CLIENT_SECRET');
  const configuredIssuer = cleanEnv('QFLI_RELAY_ISSUER') || cleanEnv('PUBLIC_BASE_URL');
  if (!clientId || !clientSecret || !configuredIssuer) {
    return { configured: false, issuer: null };
  }
  try {
    return { configured: true, issuer: new URL(configuredIssuer).origin };
  } catch {
    return { configured: false, issuer: null };
  }
}

// 非破坏性活跃票据查询：只统计当前用户与会话下尚未过期、尚未消费的票据，绝不更新 used_at。
async function getActiveGrantStatus(userId, sessionId) {
  const now = Date.now();
  const row = await db.prepare(
    `SELECT COUNT(*) AS active_count, MAX(expires_at) AS latest_expires_at
     FROM relay_grants
     WHERE user_id = ? AND session_id = ? AND used_at IS NULL AND expires_at > ?`,
  ).get(userId, sessionId, now);
  const activeCount = Number(row?.active_count || 0);
  const latestMs = row?.latest_expires_at !== null && row?.latest_expires_at !== undefined
    ? Number(row.latest_expires_at)
    : null;
  return {
    activeCount,
    hasActiveGrant: activeCount > 0,
    latestExpiresAt: latestMs && Number.isFinite(latestMs) ? new Date(latestMs).toISOString() : null,
  };
}

function logMint(result) {
  log('relay.grant_minted', { audience: result.audience, expiresAt: result.expires_at });
}

function logIntrospect(result) {
  log('relay.grant_introspected', { active: Boolean(result?.active) });
}

module.exports = {
  AUDIENCE,
  SCOPE,
  configuration,
  safeConfiguration,
  getActiveGrantStatus,
  authorizeClient,
  audienceAndScope,
  allowMint,
  allowIntrospect,
  resetLimits,
  grantFromBody,
  mintGrant,
  introspectGrant,
  displayName,
  logMint,
  logIntrospect,
};
