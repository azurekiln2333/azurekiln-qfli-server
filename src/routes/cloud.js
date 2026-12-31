// Cloud files stay in business storage and never enter terminal host mounts.
const express = require('express');
const fs = require('node:fs');
const path = require('node:path');
const db = require('../db');
const { authRequired } = require('../util');
const { audit } = require('../audit');
const { createId, isId } = require('../entity-id');
const { ApiError } = require('../gateway');
const storage = require('../cloud-storage');

const router = express.Router();
const ROOT = path.join(process.env.QFLI_DATA_DIR || path.join(__dirname, '..', '..', 'data'), 'cloud');
const mutations = new Set();

function mutate(handler) {
  return async (req, res) => {
    if (mutations.has(req.userId)) throw new ApiError(409, '云项目正在保存，请稍后重试');
    mutations.add(req.userId);
    try { await handler(req, res); } finally { mutations.delete(req.userId); }
  };
}

function ensureUserRoot(userId) {
  if (!isId('users', userId)) throw new ApiError(400, '用户 ID 无效');
  if (!fs.existsSync(ROOT)) fs.mkdirSync(ROOT, { recursive: true });
  storage.directory(ROOT);
  const dir = path.join(ROOT, `u${userId}`);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir);
  return storage.directory(dir);
}

async function projectMeta(userId, projectId) {
  if (!isId('cloud_projects', projectId)) return null;
  const row = await db.prepare('SELECT id, revision FROM cloud_projects WHERE id = ? AND user_id = ?').get(projectId, userId);
  if (!row) return null;
  const dir = path.join(ensureUserRoot(userId), `p${projectId}`);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir);
  return { id: row.id, revision: Number(row.revision || 0), dir: storage.directory(dir) };
}

async function projectDir(userId, projectId) {
  const meta = await projectMeta(userId, projectId);
  return meta ? meta.dir : null;
}

async function bumpRevision(userId, projectId) {
  await db.prepare('UPDATE cloud_projects SET revision = revision + 1 WHERE id = ? AND user_id = ?').run(projectId, userId);
  const row = await db.prepare('SELECT revision FROM cloud_projects WHERE id = ? AND user_id = ?').get(projectId, userId);
  return Number(row?.revision || 0);
}

function parseBaseRevision(value) {
  if (value === undefined || value === null || value === '') return null;
  const parsed = typeof value === 'string' && /^\d+$/.test(value.trim()) ? Number(value.trim()) : value;
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    throw new ApiError(400, 'baseRevision 必须为非负整数', { errorKey: 'cloud.invalid_precondition' });
  }
  return parsed;
}

function describeRemoteFile(full, relativePath) {
  const normalizedPath = String(relativePath).replace(/\\/g, '/');
  try {
    const stat = fs.lstatSync(full);
    if (!stat.isFile() || !storage.safeNode(stat)) {
      return { path: normalizedPath, sha256: null, size: 0, mtime: null, deleted: true };
    }
    return {
      path: normalizedPath,
      sha256: storage.sha256File(full),
      size: stat.size,
      mtime: stat.mtimeMs,
      deleted: false,
    };
  } catch (err) {
    if (err.code === 'ENOENT') {
      return { path: normalizedPath, sha256: null, size: 0, mtime: null, deleted: true };
    }
    throw err;
  }
}

function matchesExpectedSha256(remote, expected) {
  if (!expected.specified) return true;
  if (expected.absent) return remote.deleted === true;
  return remote.deleted === false && remote.sha256 === expected.sha256;
}

function matchesIfMatch(remote, currentRevision, ifMatch) {
  if (!ifMatch) return true;
  if (ifMatch.wildcard) return remote.deleted === false;
  if (ifMatch.revisionList.length > 0 && ifMatch.revisionList.includes(currentRevision)) return true;
  if (ifMatch.sha256List.length > 0 && remote.deleted === false && ifMatch.sha256List.includes(remote.sha256)) {
    return true;
  }
  return false;
}

function sendConflict(res, { revision, reason, conflicts, baseRevision }) {
  return res.status(409).json({
    error: reason === 'revision_mismatch' ? '云端项目版本已更新，存在同步冲突' : '云端文件已变更，存在同步冲突',
    errorKey: 'cloud.conflict',
    reason,
    revision,
    ...(baseRevision !== null && baseRevision !== undefined ? { baseRevision } : {}),
    conflicts,
  });
}

function filePath(dir, relative) {
  const full = storage.safeJoin(dir, relative);
  if (!full) throw new ApiError(400, '非法路径，不能访问不安全文件或 Git 内部目录');
  return full;
}

function walkTree(dir, base, out, depth = 0, budget = { entries: 0 }, { includeHash = false } = {}) {
  if (depth > 32) throw new ApiError(413, '云项目目录层级超出限制');
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (++budget.entries > 10000) throw new ApiError(413, '云项目目录数量超出限制');
    if (entry.name.toLowerCase() === '.git') continue;
    const full = path.join(dir, entry.name);
    const stat = fs.lstatSync(full);
    if (!storage.safeNode(stat)) throw new ApiError(400, '云项目含不安全文件，请管理员核对');
    if (stat.isDirectory()) walkTree(full, base, out, depth + 1, budget, { includeHash });
    else if (stat.isFile()) {
      if (out.length >= storage.MAX_FILES) throw new ApiError(413, '云项目文件数量超出限制');
      const item = { path: path.relative(base, full).replace(/\\/g, '/'), size: stat.size, mtime: stat.mtimeMs };
      if (includeHash) item.sha256 = storage.sha256File(full);
      out.push(item);
    }
  }
}

router.get('/cloud/projects', authRequired, async (req, res) => {
  const rows = await db.prepare(`SELECT id, name, revision, created_at${db.entityIdsMigrated
    ? ", (SELECT old_id FROM qfli_entity_id_migration WHERE entity_type = 'cloud_projects' AND new_id = cloud_projects.id) AS legacy_id" : ''}
    FROM cloud_projects WHERE user_id = ? ORDER BY created_at DESC, id`).all(req.userId);
  if (rows.length > storage.MAX_PROJECTS) throw new ApiError(413, '历史云项目超过限额，请管理员核对');
  const items = [];
  for (const row of rows) {
    const dir = await projectDir(req.userId, row.id);
    const files = [];
    if (dir) walkTree(dir, dir, files);
    items.push({ id: row.id, legacyId: row.legacy_id || null, name: row.name,
      revision: Number(row.revision || 0), createdAt: row.created_at, files: files.length });
  }
  res.json({ items });
});

router.post('/cloud/projects', authRequired, mutate(async (req, res) => {
  const { name } = req.body || {};
  if (typeof name !== 'string' || !name.trim() || name.length > 40) throw new ApiError(400, '项目名需为 1-40 字');
  const count = await db.prepare('SELECT COUNT(*) AS count FROM cloud_projects WHERE user_id = ?').get(req.userId);
  if (Number(count.count) >= storage.MAX_PROJECTS) throw new ApiError(413, '最多保存 50 个云项目');
  storage.usage(ensureUserRoot(req.userId));
  storage.ensureSpace(ROOT, 4096);
  const exists = await db.prepare('SELECT id FROM cloud_projects WHERE user_id = ? AND name = ?').get(req.userId, name);
  if (exists) return res.status(409).json({ error: '同名云端项目已存在' });
  const projectId = createId('cloud_projects');
  await db.prepare('INSERT INTO cloud_projects (id, user_id, name, revision) VALUES (?, ?, ?, 0)').run(projectId, req.userId, name);
  await projectDir(req.userId, projectId);
  await audit(req, { action: 'cloud.project_create', target: `cloud:${projectId}` });
  res.status(201).json({ id: projectId, name, revision: 0 });
}));

router.delete('/cloud/projects/:id', authRequired, mutate(async (req, res) => {
  const dir = await projectDir(req.userId, req.params.id);
  if (!dir) return res.status(404).json({ error: '项目不存在' });
  fs.rmSync(dir, { recursive: true, force: true });
  await db.prepare('DELETE FROM cloud_projects WHERE id = ? AND user_id = ?').run(req.params.id, req.userId);
  await audit(req, { action: 'cloud.project_delete', target: `cloud:${req.params.id}` });
  res.json({ ok: true });
}));

router.get('/cloud/projects/:id/files', authRequired, async (req, res) => {
  const project = await projectMeta(req.userId, req.params.id);
  if (!project) return res.status(404).json({ error: '项目不存在' });
  const files = [];
  walkTree(project.dir, project.dir, files, 0, { entries: 0 }, { includeHash: true });
  files.sort((a, b) => a.path.localeCompare(b.path));
  res.json({ files, revision: project.revision });
});

router.get('/cloud/projects/:id/file', authRequired, async (req, res) => {
  const project = await projectMeta(req.userId, req.params.id);
  if (!project) return res.status(404).json({ error: '项目不存在' });
  const full = filePath(project.dir, req.query.path);
  if (!fs.existsSync(full) || !fs.lstatSync(full).isFile()) return res.status(404).json({ error: '文件不存在' });
  const stat = fs.lstatSync(full);
  if (stat.size > storage.MAX_FILE_BYTES) throw new ApiError(413, '单个云文件不能超过 1 MiB');
  const buf = fs.readFileSync(full);
  res.json({
    path: req.query.path,
    content: buf.toString('base64'),
    size: stat.size,
    mtime: stat.mtimeMs,
    sha256: storage.sha256Buffer(buf),
    revision: project.revision,
  });
});

router.put('/cloud/projects/:id/file', authRequired, mutate(async (req, res) => {
  const project = await projectMeta(req.userId, req.params.id);
  if (!project) return res.status(404).json({ error: '项目不存在' });
  const { path: relative, content, baseRevision: rawBaseRevision, expectedSha256: rawExpectedSha256 } = req.body || {};
  const full = filePath(project.dir, relative);
  const data = storage.decode(content);
  const baseRevision = parseBaseRevision(rawBaseRevision);
  const expected = storage.normalizeExpectedSha256(rawExpectedSha256);
  const ifMatch = storage.parseIfMatch(req.headers['if-match']);

  if (baseRevision !== null && baseRevision !== project.revision) {
    return sendConflict(res, {
      revision: project.revision,
      baseRevision,
      reason: 'revision_mismatch',
      conflicts: [describeRemoteFile(full, relative)],
    });
  }
  if (expected.specified || ifMatch) {
    const remote = describeRemoteFile(full, relative);
    if (!matchesExpectedSha256(remote, expected) || !matchesIfMatch(remote, project.revision, ifMatch)) {
      return sendConflict(res, {
        revision: project.revision,
        baseRevision,
        reason: 'sha256_mismatch',
        conflicts: [remote],
      });
    }
  }

  storage.checkWrites(ensureUserRoot(req.userId), [{ full, data }]);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, data);
  const stat = fs.lstatSync(full);
  const sha256 = storage.sha256Buffer(data);
  const revision = await bumpRevision(req.userId, req.params.id);
  await audit(req, { action: 'cloud.file_write', target: `cloud:${req.params.id}/${relative}` });
  res.json({ path: relative, size: data.length, mtime: stat.mtimeMs, sha256, revision });
}));

router.delete('/cloud/projects/:id/file', authRequired, mutate(async (req, res) => {
  const project = await projectMeta(req.userId, req.params.id);
  if (!project) return res.status(404).json({ error: '项目不存在' });
  const relative = req.query.path;
  const full = filePath(project.dir, relative);
  const baseRevision = parseBaseRevision(req.body?.baseRevision ?? req.query?.baseRevision);
  const expected = storage.normalizeExpectedSha256(req.body?.expectedSha256 ?? req.query?.expectedSha256);
  const ifMatch = storage.parseIfMatch(req.headers['if-match']);

  if (baseRevision !== null && baseRevision !== project.revision) {
    return sendConflict(res, {
      revision: project.revision,
      baseRevision,
      reason: 'revision_mismatch',
      conflicts: [describeRemoteFile(full, relative)],
    });
  }
  if (expected.specified || ifMatch) {
    const remote = describeRemoteFile(full, relative);
    if (!matchesExpectedSha256(remote, expected) || !matchesIfMatch(remote, project.revision, ifMatch)) {
      return sendConflict(res, {
        revision: project.revision,
        baseRevision,
        reason: 'sha256_mismatch',
        conflicts: [remote],
      });
    }
  }

  fs.rmSync(full, { recursive: true, force: true });
  const revision = await bumpRevision(req.userId, req.params.id);
  await audit(req, { action: 'cloud.file_delete', target: `cloud:${req.params.id}/${relative}` });
  res.json({ ok: true, revision });
}));

router.post('/cloud/projects/:id/sync', authRequired, mutate(async (req, res) => {
  const project = await projectMeta(req.userId, req.params.id);
  if (!project) return res.status(404).json({ error: '项目不存在' });
  const { files = [], deletes = [], baseRevision: rawBaseRevision } = req.body || {};
  if (!Array.isArray(files) || !Array.isArray(deletes) || files.length + deletes.length > 512) {
    throw new ApiError(400, '每次同步最多 512 个文件操作');
  }
  const baseRevision = parseBaseRevision(rawBaseRevision);
  const writes = files.map((file) => {
    if (!file || typeof file !== 'object') throw new ApiError(400, '同步文件无效');
    const data = storage.decode(file.content);
    return {
      path: file.path,
      full: filePath(project.dir, file.path),
      data,
      sha256: storage.sha256Buffer(data),
      expected: storage.normalizeExpectedSha256(file.expectedSha256),
    };
  });
  const removals = deletes.map((entry) => {
    if (typeof entry === 'string') {
      return {
        path: entry,
        full: filePath(project.dir, entry),
        expected: storage.normalizeExpectedSha256(undefined),
      };
    }
    if (entry && typeof entry === 'object' && typeof entry.path === 'string') {
      return {
        path: entry.path,
        full: filePath(project.dir, entry.path),
        expected: storage.normalizeExpectedSha256(entry.expectedSha256),
      };
    }
    throw new ApiError(400, '同步删除项无效');
  });

  // Check optimistic concurrency preconditions BEFORE mutating disk or DB.
  if (baseRevision !== null && baseRevision !== project.revision) {
    const byPath = new Map();
    for (const op of [...writes, ...removals]) {
      const desc = describeRemoteFile(op.full, op.path);
      if (!byPath.has(desc.path)) byPath.set(desc.path, desc);
    }
    return sendConflict(res, {
      revision: project.revision,
      baseRevision,
      reason: 'revision_mismatch',
      conflicts: Array.from(byPath.values()),
    });
  }

  const shaConflicts = new Map();
  for (const op of [...writes, ...removals]) {
    if (!op.expected.specified) continue;
    const remote = describeRemoteFile(op.full, op.path);
    if (!matchesExpectedSha256(remote, op.expected) && !shaConflicts.has(remote.path)) {
      shaConflicts.set(remote.path, remote);
    }
  }
  if (shaConflicts.size > 0) {
    return sendConflict(res, {
      revision: project.revision,
      baseRevision,
      reason: 'sha256_mismatch',
      conflicts: Array.from(shaConflicts.values()),
    });
  }

  storage.checkWrites(ensureUserRoot(req.userId), writes);
  const applied = [];
  for (const file of writes) {
    fs.mkdirSync(path.dirname(file.full), { recursive: true });
    fs.writeFileSync(file.full, file.data);
    applied.push({
      path: file.path,
      size: file.data.length,
      mtime: fs.lstatSync(file.full).mtimeMs,
      sha256: file.sha256,
    });
  }
  for (const file of removals) {
    fs.rmSync(file.full, { recursive: true, force: true });
    applied.push({ path: file.path, deleted: true });
  }
  const revision = (writes.length > 0 || removals.length > 0)
    ? await bumpRevision(req.userId, req.params.id)
    : project.revision;
  await audit(req, { action: 'cloud.sync', target: `cloud:${req.params.id}`,
    detail: `write=${writes.length} delete=${removals.length} rev=${revision}` });
  res.json({ applied, revision });
}));

router.post('/cloud/projects/:id/git', authRequired, (_req, res) => {
  res.status(503).json({ error: '云端 Git 安全执行环境尚未配置，已禁止宿主机执行' });
});

module.exports = router;
