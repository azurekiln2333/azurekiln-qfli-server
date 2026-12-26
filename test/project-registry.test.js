// 账号项目清单：真实 Express 路由 + 真实数据库。
// 默认用 SQLite 临时目录。设置 QFLI_TEST_MYSQL=1 和 MYSQL_* 测试库后，同一组用例跑在 MySQL 上。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const MYSQL = process.env.QFLI_TEST_MYSQL === '1';
if (MYSQL && !/test/i.test(process.env.MYSQL_DATABASE || '')) {
  throw new Error('拒绝运行：MYSQL_DATABASE 必须包含 test');
}
process.env.DB_DRIVER = MYSQL ? 'mysql' : 'sqlite';
if (!MYSQL) process.env.QFLI_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'qfli-projects-'));
process.env.QFLI_JWT_SECRET = 'test-jwt-secret-that-is-long-enough-123456';

const express = require('express');
const db = require('../src/db');
const { createId, isId } = require('../src/entity-id');
const { ApiError } = require('../src/gateway');
const util = require('../src/util');

// 登录由别的用例覆盖。这里用请求头直接指定账号。
util.authRequired = (req, _res, next) => {
  req.userId = req.headers['x-test-user'];
  req.user = { id: req.userId, username: 'tester' };
  next();
};
const routes = require('../src/routes/projects');

const alice = createId('users');
const bob = createId('users');
const id = () => createId('account_projects');
const github = (name, repoId) => ({ provider: 'github', url: `https://github.com/octocat/${name}.git`, repoId });

let server;
test.before(async () => {
  await db.ready;
  for (const user of [alice, bob]) {
    await db.prepare('INSERT INTO users (id, gateway_user_id) VALUES (?, ?)').run(user, `gateway-${user}`);
  }
  for (const layer of routes.stack) {
    for (const handler of layer.route.stack) {
      const original = handler.handle;
      handler.handle = (req, res, next) => Promise.resolve(original(req, res, next)).catch(next);
    }
  }
  const app = express();
  app.use(express.json());
  app.use('/api', routes);
  app.use((error, _req, res, _next) => {
    if (error instanceof ApiError) return res.status(error.status).json({ error: error.message, ...error.details });
    res.status(500).json({ error: error.stack });
  });
  await new Promise(resolve => { server = app.listen(0, '127.0.0.1', resolve); });
});
test.after(async () => {
  server.close();
  await db.close();
});

async function api(method, route, body, user = alice) {
  const response = await fetch(`http://127.0.0.1:${server.address().port}/api${route}`, {
    method,
    headers: { 'content-type': 'application/json', 'x-test-user': user },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: response.status, body: await response.json() };
}

const save = (projectId, body, user) => api('PUT', `/projects/${projectId}`, body, user);
const list = (since, user) => api('GET', since === undefined ? '/projects' : `/projects?since=${since}`, undefined, user);

test('a project is created, listed and updated with its bindings', async () => {
  const project = id();
  assert.ok(isId('account_projects', project));
  const created = await save(project, {
    baseVersion: 0, name: '首个项目 🚀', primary: github('first', '101'),
    mirrors: [{ provider: 'gitee', url: 'https://gitee.com/octocat/first.git' }],
    defaultBranch: 'main', forkOf: 'https://github.com/upstream/first',
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  assert.equal(created.body.version, 1);
  assert.equal(created.body.name, '首个项目 🚀');
  assert.deepEqual(created.body.primary, github('first', '101'));
  assert.deepEqual(created.body.mirrors, [{ provider: 'gitee', url: 'https://gitee.com/octocat/first.git', repoId: null }]);

  const updated = await save(project, { baseVersion: 1, name: '改名', primary: github('first', '101') });
  assert.equal(updated.status, 200);
  assert.equal(updated.body.version, 2);
  assert.deepEqual(updated.body.mirrors, []);

  const { body } = await list();
  assert.equal(body.full, true);
  assert.equal(body.items.find(item => item.id === project).name, '改名');
  assert.equal(body.items.find(item => item.id === project).deleted, false);
});

test('a stale edit returns the current project and changes nothing', async () => {
  const project = id();
  await save(project, { baseVersion: 0, name: 'conflict' });
  await save(project, { baseVersion: 1, name: 'from phone' });
  const stale = await save(project, { baseVersion: 1, name: 'from computer' });
  assert.equal(stale.status, 409);
  assert.equal(stale.body.errorKey, 'project.version_conflict');
  assert.equal(stale.body.current.name, 'from phone');
  assert.equal(stale.body.current.version, 2);
});

test('repeating a write whose answer was lost succeeds without a new version', async () => {
  const project = id();
  const body = { baseVersion: 0, name: 'retry', primary: github('retry') };
  assert.equal((await save(project, body)).status, 201);
  const again = await save(project, body);
  assert.equal(again.status, 200);
  assert.equal(again.body.version, 1);
});

test('one repository is one project, whatever its address looks like', async () => {
  const project = id();
  await save(project, { baseVersion: 0, name: 'one', primary: github('One', '500') });
  for (const primary of [
    { provider: 'github', url: 'git@github.com:octocat/one.git' },
    { provider: 'github', url: 'ssh://git@github.com/Octocat/one' },
    { provider: 'github', url: 'https://github.com/octocat/ONE/' },
    { provider: 'github', url: 'https://github.com/octocat/renamed', repoId: '500' },
  ]) {
    const duplicate = await save(id(), { baseVersion: 0, name: 'two', primary });
    assert.equal(duplicate.status, 409, primary.url);
    assert.equal(duplicate.body.errorKey, 'project.duplicate');
    assert.equal(duplicate.body.current.id, project);
  }
  assert.equal((await save(id(), { baseVersion: 0, name: 'no repository' })).status, 201);
  assert.equal((await save(id(), { baseVersion: 0, name: 'also none' })).status, 201);
});

test('addresses with credentials and unknown shapes are refused', async () => {
  for (const url of [
    'https://token@github.com/a/b', 'https://user:secret@github.com/a/b', 'ssh://git:secret@host/a/b',
    'https://github.com/a/b?token=x', 'https://github.com/a/b#x', 'file:///etc/passwd', 'https://github.com/',
    'https://github.com/a b', 'nonsense', '', 7,
  ]) {
    const refused = await save(id(), { baseVersion: 0, name: 'bad', primary: { provider: 'github', url } });
    assert.equal(refused.status, 400, String(url));
    assert.ok(!JSON.stringify(refused.body).includes('secret'));
  }
  for (const body of [{ baseVersion: 0 }, { name: 'x' }, { baseVersion: -1, name: 'x' }, { baseVersion: 0, name: ' ' },
    { baseVersion: 0, name: 'x', mirrors: 'no' }, { baseVersion: 0, name: 'x', cloudProjectId: 'proj_1' }, []]) {
    assert.equal((await save(id(), body)).status, 400, JSON.stringify(body));
  }
  assert.equal((await save('proj_1', { baseVersion: 0, name: 'x' })).status, 400);
});

test('an incremental read returns only later changes, removals included', async () => {
  const kept = id();
  const removed = id();
  await save(kept, { baseVersion: 0, name: 'kept' });
  await save(removed, { baseVersion: 0, name: 'removed' });
  const { cursor } = (await list()).body;
  assert.deepEqual((await list(cursor)).body, { items: [], cursor, full: false });

  assert.equal((await api('DELETE', `/projects/${removed}?version=7`)).status, 409);
  assert.equal((await api('DELETE', `/projects/${removed}`)).status, 400);
  const gone = await api('DELETE', `/projects/${removed}?version=1`);
  assert.equal(gone.body.deleted, true);
  assert.equal((await api('DELETE', `/projects/${removed}?version=1`)).status, 200);

  const later = (await list(cursor)).body;
  assert.deepEqual(later.items.map(item => [item.id, item.deleted]), [[removed, true]]);
  assert.ok(!(await list()).body.items.some(item => item.id === removed));

  const restored = await save(removed, { baseVersion: 2, name: 'removed' });
  assert.equal(restored.body.deleted, false);
  assert.equal(restored.body.version, 3);
});

test('a client that is ahead of a restored database gets the full list', async () => {
  const { body } = await list('999999999');
  assert.equal(body.full, true);
  assert.ok(body.items.length > 0);
  assert.equal((await list('abc')).status, 400);
});

test('device records do not disturb the project version', async () => {
  const project = id();
  await save(project, { baseVersion: 0, name: 'devices' });
  const { cursor } = (await list()).body;
  const device = `/projects/${project}/devices/laptop-0001`;
  const added = await api('PUT', device, { name: '公司的电脑', state: 'partial' });
  assert.equal(added.status, 200);
  assert.equal(added.body.version, 1);
  await api('PUT', device, { name: '公司的电脑', state: 'complete' });
  const seen = (await list(cursor)).body.items;
  assert.equal(seen.length, 1);
  assert.deepEqual(seen[0].devices.map(({ id: key, name, state }) => ({ key, name, state })),
    [{ key: 'laptop-0001', name: '公司的电脑', state: 'complete' }]);
  assert.equal((await save(project, { baseVersion: 1, name: 'still editable' })).status, 200);
  assert.deepEqual((await api('DELETE', device)).body.devices, []);
  assert.equal((await api('PUT', device, { name: 'x', state: 'stolen' })).status, 400);
  assert.equal((await api('PUT', `/projects/${id()}/devices/laptop-0001`, { name: 'x', state: 'partial' })).status, 404);
});

test('accounts never see or change each other’s projects', async () => {
  const project = id();
  await save(project, { baseVersion: 0, name: 'private', primary: github('private') });
  assert.ok(!(await list(undefined, bob)).body.items.some(item => item.id === project));
  assert.equal((await save(project, { baseVersion: 1, name: 'stolen' }, bob)).status, 404);
  assert.equal((await api('DELETE', `/projects/${project}?version=1`, undefined, bob)).status, 404);
  assert.equal((await save(id(), { baseVersion: 0, name: 'same repository', primary: github('private') }, bob)).status, 201);

  const cloud = createId('cloud_projects');
  await db.prepare('INSERT INTO cloud_projects (id, user_id, name) VALUES (?, ?, ?)').run(cloud, alice, 'cloud');
  assert.equal((await save(id(), { baseVersion: 0, name: 'cloud', cloudProjectId: cloud }, bob)).status, 400);
  assert.equal((await save(id(), { baseVersion: 0, name: 'cloud', cloudProjectId: cloud })).status, 201);
});

test('concurrent writes keep every change visible to an incremental reader', async () => {
  const user = createId('users');
  await db.prepare('INSERT INTO users (id, gateway_user_id) VALUES (?, ?)').run(user, `gateway-${user}`);
  const ids = Array.from({ length: 8 }, id);
  const results = await Promise.all(ids.map(item => save(item, { baseVersion: 0, name: item.slice(-8) }, user)));
  assert.deepEqual(results.map(result => result.status), ids.map(() => 201), JSON.stringify(results));
  assert.equal((await list('0', user)).body.items.length, ids.length);

  const same = await Promise.all(Array.from({ length: 4 }, () => save(id(),
    { baseVersion: 0, name: 'race', primary: github('race') }, user)));
  assert.deepEqual(same.map(result => result.status).sort(), [201, 409, 409, 409]);
});
