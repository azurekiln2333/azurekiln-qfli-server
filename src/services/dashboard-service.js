// Read-only aggregation service for the server-hosted Sync Dashboard & Admin Console.
// Keeps optional upstream quota service integration strictly optional and disabled by default.
const fs = require('node:fs');
const path = require('node:path');
const db = require('../db');
const cloudStorage = require('../cloud-storage');
const moderation = require('../moderation-service');
const { isId } = require('../entity-id');
const pkg = require('../../package.json');

const CLOUD_ROOT = path.join(__dirname, '..', '..', 'data', 'cloud');
const MAX_USER_BYTES = 256 * 1024 * 1024;
const SERVER_STARTED_AT = Date.now();
const MAX_ADMIN_SCAN_ENTRIES = 50000;

function cleanEnv(name) {
  const value = process.env[name];
  return typeof value === 'string' ? value.trim() : '';
}

function quotaConfig() {
  const rawUrl = cleanEnv('QFLI_QUOTA_SERVICE_URL');
  if (!rawUrl) return null;
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  const baseUrl = rawUrl.replace(/\/+$/, '');
  const token = cleanEnv('QFLI_QUOTA_SERVICE_TOKEN');
  const rawTimeout = Number(process.env.QFLI_QUOTA_SERVICE_TIMEOUT_MS);
  const timeoutMs = Number.isInteger(rawTimeout)
    ? Math.min(15000, Math.max(500, rawTimeout))
    : 3000;
  return { baseUrl, token, timeoutMs };
}

async function fetchOptionalQuota(endpointPath, queryParams = {}) {
  const cfg = quotaConfig();
  if (!cfg) {
    return { configured: false, status: 'not_configured' };
  }

  const url = new URL(`${cfg.baseUrl}${endpointPath}`);
  for (const [key, value] of Object.entries(queryParams)) {
    if (value !== undefined && value !== null && value !== '') {
      url.searchParams.set(key, String(value));
    }
  }

  const headers = { accept: 'application/json' };
  if (cfg.token) headers.authorization = `Bearer ${cfg.token}`;

  try {
    const response = await fetch(url.toString(), {
      method: 'GET',
      headers,
      signal: AbortSignal.timeout(cfg.timeoutMs),
    });
    if (!response.ok) {
      return {
        configured: true,
        status: 'unavailable',
        httpStatus: response.status,
      };
    }
    const contentType = response.headers.get('content-type') || '';
    if (!contentType.includes('application/json')) {
      return {
        configured: true,
        status: 'unavailable',
        httpStatus: response.status,
      };
    }
    const data = await response.json();
    return {
      configured: true,
      status: 'ok',
      summary: data,
    };
  } catch {
    return {
      configured: true,
      status: 'unavailable',
    };
  }
}

async function fetchAccountQuotaSummary({ userId, gatewayUserId }) {
  return fetchOptionalQuota('/api/quota/account-summary', {
    userId,
    subject: gatewayUserId || undefined,
  });
}

async function fetchSiteQuotaSummary() {
  return fetchOptionalQuota('/api/quota/site-summary');
}

function sqlUtcTimestamp(ms) {
  return new Date(ms).toISOString().slice(0, 19).replace('T', ' ');
}

function scanDirectoryStats(rootDir, maxEntries = MAX_ADMIN_SCAN_ENTRIES) {
  const stats = { files: 0, bytes: 0, directories: 0, truncated: false };
  if (!fs.existsSync(rootDir)) return stats;

  let entriesSeen = 0;
  function visit(dir, depth) {
    if (depth > 34 || stats.truncated) return;
    let items;
    try {
      items = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of items) {
      if (++entriesSeen > maxEntries) {
        stats.truncated = true;
        return;
      }
      if (entry.name.toLowerCase() === '.git') continue;
      const full = path.join(dir, entry.name);
      let info;
      try {
        info = fs.lstatSync(full);
      } catch {
        continue;
      }
      if (info.isSymbolicLink()) continue;
      if (info.isDirectory()) {
        stats.directories += 1;
        visit(full, depth + 1);
      } else if (info.isFile()) {
        stats.files += 1;
        stats.bytes += info.size;
      }
    }
  }

  visit(rootDir, 0);
  return stats;
}

async function getUserStorageSummary(userId) {
  let projectCount = 0;
  try {
    const row = await db.prepare('SELECT COUNT(*) AS n FROM cloud_projects WHERE user_id = ?').get(userId);
    projectCount = Number(row?.n || 0);
  } catch {
    projectCount = 0;
  }

  let files = 0;
  let bytes = 0;
  if (isId('users', userId)) {
    const userDir = path.join(CLOUD_ROOT, `u${userId}`);
    if (fs.existsSync(userDir)) {
      const scanned = scanDirectoryStats(userDir, 10000);
      files = scanned.files;
      bytes = scanned.bytes;
    }
  }

  return {
    projects: projectCount,
    files,
    bytes,
    limits: {
      maxProjects: cloudStorage.MAX_PROJECTS,
      maxFiles: cloudStorage.MAX_FILES,
      maxFileBytes: cloudStorage.MAX_FILE_BYTES,
      maxUserBytes: MAX_USER_BYTES,
    },
  };
}

function relayConfigured() {
  const clientId = cleanEnv('QFLI_RELAY_CLIENT_ID');
  const clientSecret = cleanEnv('QFLI_RELAY_CLIENT_SECRET');
  const issuer = cleanEnv('QFLI_RELAY_ISSUER') || cleanEnv('PUBLIC_BASE_URL');
  return Boolean(clientId && clientSecret && issuer);
}

async function getUserRelaySummary(userId) {
  const configured = relayConfigured();
  const now = Date.now();
  try {
    const activeRow = await db.prepare(
      'SELECT COUNT(*) AS n FROM relay_grants WHERE user_id = ? AND used_at IS NULL AND expires_at > ?',
    ).get(userId, now);
    const recentRows = await db.prepare(
      `SELECT audience, scope, name, created_at, expires_at, used_at
       FROM relay_grants
       WHERE user_id = ?
       ORDER BY created_at DESC
       LIMIT 5`,
    ).all(userId);
    return {
      configured,
      available: true,
      activeGrants: Number(activeRow?.n || 0),
      recentGrants: recentRows.map((row) => ({
        audience: row.audience,
        scope: row.scope,
        name: row.name || '',
        createdAt: Number(row.created_at),
        expiresAt: Number(row.expires_at),
        usedAt: row.used_at == null ? null : Number(row.used_at),
        status: row.used_at != null ? 'used' : (Number(row.expires_at) > now ? 'active' : 'expired'),
      })),
    };
  } catch {
    return {
      configured,
      available: false,
      activeGrants: 0,
      recentGrants: [],
    };
  }
}

async function safeCount(sql, ...params) {
  try {
    const row = await db.prepare(sql).get(...params);
    return Number(row?.n || 0);
  } catch {
    return null;
  }
}

async function getAdminOverview() {
  const now = Date.now();
  const dayAgoMs = now - 24 * 60 * 60 * 1000;
  const dayAgoSql = sqlUtcTimestamp(dayAgoMs);

  const [
    usersTotal,
    activeSessions,
    projectsTotal,
    postsTotal,
    commentsTotal,
    activeRelayGrants,
    usedRelayGrants24h,
    totalRelayGrants,
    openReports,
    totalReports,
    pendingPosts,
    bannedUsers,
    mutedUsers,
    auditTotal,
    auditLast24h,
    quotaSiteSummary,
  ] = await Promise.all([
    safeCount('SELECT COUNT(*) AS n FROM users'),
    safeCount('SELECT COUNT(*) AS n FROM auth_sessions WHERE expires_at > ?', now),
    safeCount('SELECT COUNT(*) AS n FROM cloud_projects'),
    safeCount('SELECT COUNT(*) AS n FROM posts'),
    safeCount('SELECT COUNT(*) AS n FROM comments'),
    safeCount('SELECT COUNT(*) AS n FROM relay_grants WHERE used_at IS NULL AND expires_at > ?', now),
    safeCount('SELECT COUNT(*) AS n FROM relay_grants WHERE used_at IS NOT NULL AND used_at >= ?', dayAgoMs),
    safeCount('SELECT COUNT(*) AS n FROM relay_grants'),
    safeCount("SELECT COUNT(*) AS n FROM reports WHERE status = 'open'"),
    safeCount('SELECT COUNT(*) AS n FROM reports'),
    safeCount("SELECT COUNT(*) AS n FROM posts WHERE status = 'pending'"),
    safeCount('SELECT COUNT(*) AS n FROM user_moderation WHERE banned = 1'),
    safeCount('SELECT COUNT(*) AS n FROM user_moderation WHERE muted = 1'),
    safeCount('SELECT COUNT(*) AS n FROM audit_logs'),
    safeCount('SELECT COUNT(*) AS n FROM audit_logs WHERE created_at >= ?', dayAgoSql),
    fetchSiteQuotaSummary(),
  ]);

  let prePublishEnabled = null;
  try {
    prePublishEnabled = await moderation.prePublishEnabled();
  } catch {
    prePublishEnabled = null;
  }

  let recentAudit = [];
  try {
    const rows = await db.prepare(
      `SELECT id, user_id, username, action, target, platform, created_at
       FROM audit_logs
       ORDER BY created_at DESC, id DESC
       LIMIT 10`,
    ).all();
    recentAudit = rows.map((row) => ({
      id: row.id,
      userId: row.user_id || null,
      username: row.username || null,
      action: row.action,
      target: row.target || null,
      platform: row.platform || null,
      createdAt: row.created_at,
    }));
  } catch {
    recentAudit = [];
  }

  const cloudStats = scanDirectoryStats(CLOUD_ROOT);
  const mem = process.memoryUsage();

  return {
    runtime: {
      ok: true,
      name: pkg.name,
      version: pkg.version,
      nodeVersion: process.version,
      dbDriver: db.driver,
      uptimeSeconds: Math.floor(process.uptime()),
      startedAt: new Date(SERVER_STARTED_AT).toISOString(),
      memory: {
        rssBytes: mem.rss,
        heapUsedBytes: mem.heapUsed,
        heapTotalBytes: mem.heapTotal,
      },
    },
    counts: {
      users: usersTotal,
      activeSessions,
      cloudProjects: projectsTotal,
      syncedFiles: cloudStats.files,
      syncedBytes: cloudStats.bytes,
      storageScanTruncated: cloudStats.truncated,
      posts: postsTotal,
      comments: commentsTotal,
    },
    relay: {
      configured: relayConfigured(),
      available: totalRelayGrants !== null,
      activeGrants: activeRelayGrants ?? 0,
      usedGrants24h: usedRelayGrants24h ?? 0,
      totalGrants: totalRelayGrants ?? 0,
    },
    moderation: {
      available: openReports !== null || prePublishEnabled !== null,
      prePublishEnabled,
      openReports,
      totalReports,
      pendingPosts,
      bannedUsers,
      mutedUsers,
    },
    audit: {
      available: auditTotal !== null,
      total: auditTotal ?? 0,
      last24h: auditLast24h ?? 0,
      recent: recentAudit,
    },
    quotaService: quotaSiteSummary,
  };
}

module.exports = {
  quotaConfig,
  fetchAccountQuotaSummary,
  fetchSiteQuotaSummary,
  getUserStorageSummary,
  getUserRelaySummary,
  getAdminOverview,
};
