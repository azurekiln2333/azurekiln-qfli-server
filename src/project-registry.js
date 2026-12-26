// 账号项目清单的读写规则。
//
// - 每次修改带上手里的 baseVersion。对不上就返回 409 和服务器上的当前内容，由客户端合并。
// - 同一个账号里，同一个仓库只有一项。两台设备各自离线添加时，后到的拿到已有的那一项。
// - 移走只做标记。仓库、云端文件和设备上的文件都不动。
const crypto = require('node:crypto');
const db = require('./db');
const { ApiError } = require('./gateway');
const { isId } = require('./entity-id');

const MAX_PROJECTS = 500;
const MAX_ROWS = 2000; // 含已移走的标记行。
const MAX_MIRRORS = 16;
const MAX_DEVICES = 50;
const DEVICE_STATES = new Set(['partial', 'complete']);
const CONTROL = /[\x00-\x1f\x7f]/;

function text(value, field, max, { required = false } = {}) {
  if (value === undefined || value === null || value === '') {
    if (required) throw new ApiError(400, `${field}不能为空`);
    return null;
  }
  if (typeof value !== 'string' || value.length > max || CONTROL.test(value) || !value.trim()) {
    throw new ApiError(400, `${field}无效`);
  }
  return value.trim();
}

// 只接受不带凭据的仓库地址。SSH 地址里的 git@ 是固定用户名，不是凭据。
function parseRemoteUrl(value) {
  const invalid = () => new ApiError(400, '仓库地址无效，或带有凭据');
  if (typeof value !== 'string' || value.length > 512 || /[\s\x00-\x1f\x7f\\]/.test(value)) throw invalid();
  const scp = /^git@([A-Za-z0-9.-]+):([^/:][^:]*)$/.exec(value);
  let url;
  try {
    url = new URL(scp ? `ssh://git@${scp[1]}/${scp[2]}` : value);
  } catch {
    throw invalid();
  }
  const ssh = url.protocol === 'ssh:';
  if ((!ssh && url.protocol !== 'https:' && url.protocol !== 'http:') || !url.hostname ||
      url.password || (url.username && !(ssh && url.username === 'git')) || url.search || url.hash) {
    throw invalid();
  }
  const path = url.pathname.replace(/^\/+|\/+$/g, '').replace(/\.git$/i, '');
  if (!path) throw invalid();
  // 端口只在 HTTP(S) 下区分仓库：同一个仓库的 SSH 端口常和网页端口不同。
  const host = (ssh ? url.hostname : url.host).toLowerCase();
  return { url: value, host, path: path.toLowerCase() };
}

function remote(value, field) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new ApiError(400, `${field}无效`);
  const provider = text(value.provider, `${field}的平台`, 32, { required: true });
  if (!/^[a-z0-9][a-z0-9-]*$/.test(provider)) throw new ApiError(400, `${field}的平台无效`);
  const parsed = parseRemoteUrl(value.url);
  const repoId = text(value.repoId, `${field}的仓库编号`, 128);
  return { data: { provider, url: parsed.url, repoId }, parsed };
}

const digest = value => crypto.createHash('sha256').update(value).digest('hex');

function parseProject(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new ApiError(400, '项目信息无效');
  const primary = body.primary == null ? null : remote(body.primary, '主仓库');
  const mirrors = body.mirrors ?? [];
  if (!Array.isArray(mirrors) || mirrors.length > MAX_MIRRORS) {
    throw new ApiError(400, `备份仓库最多 ${MAX_MIRRORS} 个`);
  }
  const cloudProjectId = body.cloudProjectId ?? null;
  if (cloudProjectId !== null && !isId('cloud_projects', cloudProjectId)) throw new ApiError(400, '云项目 ID 无效');
  const forkOf = body.forkOf ? parseRemoteUrl(body.forkOf).url : null;
  return {
    name: text(body.name, '项目名', 100, { required: true }),
    primary_remote: primary && JSON.stringify(primary.data),
    remote_key: primary && digest(`${primary.parsed.host}/${primary.parsed.path}`),
    repo_key: primary?.data.repoId
      ? digest(`${primary.data.provider}\n${primary.parsed.host}\n${primary.data.repoId}`) : null,
    mirrors: JSON.stringify(mirrors.map(item => remote(item, '备份仓库').data)),
    default_branch: text(body.defaultBranch, '默认分支', 255),
    fork_of: forkOf,
    cloud_project_id: cloudProjectId,
  };
}

const CONTENT = ['name', 'primary_remote', 'remote_key', 'repo_key', 'mirrors', 'default_branch', 'fork_of', 'cloud_project_id'];

function requireId(id) {
  if (!isId('account_projects', id)) throw new ApiError(400, '项目编号无效');
}

function requireVersion(value) {
  if (!Number.isInteger(value) || value < 0) throw new ApiError(400, '版本号无效');
}

function view(row, devices) {
  return {
    id: row.id,
    name: row.name,
    primary: row.primary_remote ? JSON.parse(row.primary_remote) : null,
    mirrors: JSON.parse(row.mirrors),
    defaultBranch: row.default_branch,
    forkOf: row.fork_of,
    cloudProjectId: row.cloud_project_id,
    version: Number(row.version),
    deleted: Boolean(row.deleted),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
    devices: devices
      .filter(device => device.project_id === row.id)
      .map(device => ({ id: device.device_id, name: device.device_name, state: device.state,
        updatedAt: Number(device.updated_at) })),
  };
}

const findRow = (source, userId, id) => source
  .prepare('SELECT * FROM account_projects WHERE user_id = ? AND id = ?').get(userId, id);

async function projectView(source, userId, id) {
  const row = await findRow(source, userId, id);
  const devices = await source.prepare(
    'SELECT * FROM account_project_devices WHERE user_id = ? AND project_id = ? ORDER BY device_id',
  ).all(userId, id);
  return view(row, devices);
}

// 先锁账号的序号行，再读写项目。同一账号的写入因此逐个提交。
async function write(userId, work) {
  return db.transaction(async tx => {
    // 一条语句完成新增或递增。拆成两条时，MySQL 上的并发写入会互相等锁而死锁。
    await tx.prepare(`INSERT INTO account_project_cursors (user_id, seq) VALUES (?, 1) ${db.driver === 'sqlite'
      ? 'ON CONFLICT(user_id) DO UPDATE SET seq = seq + 1'
      : 'ON DUPLICATE KEY UPDATE seq = seq + 1'}`).run(userId);
    const { seq } = await tx.prepare('SELECT seq FROM account_project_cursors WHERE user_id = ?').get(userId);
    return work(tx, Number(seq));
  });
}

async function list(userId, since) {
  let from = null;
  if (since !== undefined) {
    if (typeof since !== 'string' || !/^\d{1,15}$/.test(since)) throw new ApiError(400, '同步位置无效');
    from = Number(since);
  }
  // 先读序号再读项目：读到更新的项目只会让下次多取一遍，不会漏。
  const cursor = Number((await db.prepare('SELECT seq FROM account_project_cursors WHERE user_id = ?')
    .get(userId))?.seq || 0);
  // 数据库从备份恢复后，客户端的位置可能比服务器还新。这时给完整清单。
  const full = from === null || from > cursor;
  const rows = full
    ? await db.prepare('SELECT * FROM account_projects WHERE user_id = ? AND deleted = 0 ORDER BY id').all(userId)
    : await db.prepare('SELECT * FROM account_projects WHERE user_id = ? AND seq > ? ORDER BY id').all(userId, from);
  const devices = rows.length
    ? await db.prepare('SELECT * FROM account_project_devices WHERE user_id = ? ORDER BY device_id').all(userId) : [];
  return { items: rows.map(row => view(row, devices)), cursor: String(cursor), full };
}

async function conflict(tx, userId, id, message, errorKey) {
  return new ApiError(409, message, { errorKey, current: await projectView(tx, userId, id) });
}

async function save(userId, id, body) {
  requireId(id);
  const next = parseProject(body);
  const base = body.baseVersion;
  requireVersion(base);
  return write(userId, async (tx, seq) => {
    const row = await findRow(tx, userId, id);
    // 上一次其实写成功了、只是没收到回应：内容相同就当作成功。
    if (row && !row.deleted && CONTENT.every(key => (row[key] ?? null) === next[key])) {
      return { project: await projectView(tx, userId, id), changed: false, created: false };
    }
    if (!row && base !== 0) throw new ApiError(404, '项目不存在', { errorKey: 'project.not_found' });
    if (row && Number(row.version) !== base) {
      throw await conflict(tx, userId, id, '项目已在另一台设备上修改', 'project.version_conflict');
    }
    if (next.cloud_project_id && next.cloud_project_id !== row?.cloud_project_id) {
      const owned = await tx.prepare('SELECT id FROM cloud_projects WHERE id = ? AND user_id = ?')
        .get(next.cloud_project_id, userId);
      if (!owned) throw new ApiError(400, '云项目不存在');
    }
    const same = await tx.prepare(`SELECT id FROM account_projects WHERE user_id = ? AND id <> ? AND deleted = 0
      AND (remote_key = ? OR repo_key = ? OR cloud_project_id = ?) ORDER BY id LIMIT 1`)
      .get(userId, id, next.remote_key, next.repo_key, next.cloud_project_id);
    if (same) throw await conflict(tx, userId, same.id, '这个仓库已经在项目清单里', 'project.duplicate');
    if (!row || row.deleted) {
      const live = await tx.prepare('SELECT COUNT(*) AS count FROM account_projects WHERE user_id = ? AND deleted = 0').get(userId);
      const rows = await tx.prepare('SELECT COUNT(*) AS count FROM account_projects WHERE user_id = ?').get(userId);
      if (Number(live.count) >= MAX_PROJECTS || (!row && Number(rows.count) >= MAX_ROWS)) {
        throw new ApiError(413, `项目清单最多保存 ${MAX_PROJECTS} 个项目`);
      }
    }
    const now = Date.now();
    const values = CONTENT.map(key => next[key]);
    if (row) {
      await tx.prepare(`UPDATE account_projects SET ${CONTENT.map(key => `${key} = ?`).join(', ')},
        version = ?, seq = ?, deleted = 0, updated_at = ? WHERE user_id = ? AND id = ?`)
        .run(...values, Number(row.version) + 1, seq, now, userId, id);
    } else {
      await tx.prepare(`INSERT INTO account_projects
        (user_id, id, ${CONTENT.join(', ')}, version, seq, deleted, created_at, updated_at)
        VALUES (?, ?, ${CONTENT.map(() => '?').join(', ')}, 1, ?, 0, ?, ?)`)
        .run(userId, id, ...values, seq, now, now);
    }
    return { project: await projectView(tx, userId, id), changed: true, created: !row };
  });
}

async function remove(userId, id, version) {
  requireId(id);
  requireVersion(version);
  return write(userId, async (tx, seq) => {
    const row = await findRow(tx, userId, id);
    if (!row) throw new ApiError(404, '项目不存在', { errorKey: 'project.not_found' });
    if (row.deleted) return { project: await projectView(tx, userId, id), changed: false };
    if (Number(row.version) !== version) {
      throw await conflict(tx, userId, id, '项目已在另一台设备上修改', 'project.version_conflict');
    }
    await tx.prepare('UPDATE account_projects SET deleted = 1, version = ?, seq = ?, updated_at = ? WHERE user_id = ? AND id = ?')
      .run(version + 1, seq, Date.now(), userId, id);
    return { project: await projectView(tx, userId, id), changed: true };
  });
}

// 设备状态不占用项目版本号，只更新序号，让其他设备能看到。
async function saveDevice(userId, id, deviceId, body) {
  requireId(id);
  requireDevice(deviceId);
  const name = text(body?.name, '设备名', 64, { required: true });
  if (!DEVICE_STATES.has(body.state)) throw new ApiError(400, '设备状态无效');
  return write(userId, async (tx, seq) => {
    const row = await findRow(tx, userId, id);
    if (!row || row.deleted) throw new ApiError(404, '项目不存在', { errorKey: 'project.not_found' });
    const existing = await findDevice(tx, userId, id, deviceId);
    const now = Date.now();
    if (existing) {
      if (existing.device_name === name && existing.state === body.state) return projectView(tx, userId, id);
      await tx.prepare(`UPDATE account_project_devices SET device_name = ?, state = ?, updated_at = ?
        WHERE user_id = ? AND project_id = ? AND device_id = ?`).run(name, body.state, now, userId, id, deviceId);
    } else {
      const { count } = await tx.prepare('SELECT COUNT(*) AS count FROM account_project_devices WHERE user_id = ? AND project_id = ?')
        .get(userId, id);
      if (Number(count) >= MAX_DEVICES) throw new ApiError(413, `每个项目最多记录 ${MAX_DEVICES} 台设备`);
      await tx.prepare(`INSERT INTO account_project_devices (user_id, project_id, device_id, device_name, state, updated_at)
        VALUES (?, ?, ?, ?, ?, ?)`).run(userId, id, deviceId, name, body.state, now);
    }
    await touch(tx, userId, id, seq);
    return projectView(tx, userId, id);
  });
}

async function removeDevice(userId, id, deviceId) {
  requireId(id);
  requireDevice(deviceId);
  return write(userId, async (tx, seq) => {
    const row = await findRow(tx, userId, id);
    if (!row) throw new ApiError(404, '项目不存在', { errorKey: 'project.not_found' });
    if (await findDevice(tx, userId, id, deviceId)) {
      await tx.prepare('DELETE FROM account_project_devices WHERE user_id = ? AND project_id = ? AND device_id = ?')
        .run(userId, id, deviceId);
      await touch(tx, userId, id, seq);
    }
    return projectView(tx, userId, id);
  });
}

const findDevice = (tx, userId, id, deviceId) => tx.prepare(
  'SELECT device_name, state FROM account_project_devices WHERE user_id = ? AND project_id = ? AND device_id = ?',
).get(userId, id, deviceId);

const touch = (tx, userId, id, seq) => tx
  .prepare('UPDATE account_projects SET seq = ? WHERE user_id = ? AND id = ?').run(seq, userId, id);

function requireDevice(deviceId) {
  if (!/^[A-Za-z0-9_-]{8,64}$/.test(deviceId)) throw new ApiError(400, '设备编号无效');
}

module.exports = { list, save, remove, saveDevice, removeDevice, MAX_PROJECTS };
