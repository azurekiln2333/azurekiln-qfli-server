// 账号项目清单接口。只读写当前登录账号自己的行。
const express = require('express');
const { authRequired } = require('../util');
const { audit } = require('../audit');
const registry = require('../project-registry');

const router = express.Router();

router.get('/projects', authRequired, async (req, res) => {
  res.json(await registry.list(req.userId, req.query.since));
});

router.put('/projects/:id', authRequired, async (req, res) => {
  const { project, changed, created } = await registry.save(req.userId, req.params.id, req.body);
  if (changed) {
    await audit(req, { action: created ? 'project.create' : 'project.update', target: `project:${project.id}` });
  }
  res.status(created ? 201 : 200).json(project);
});

router.delete('/projects/:id', authRequired, async (req, res) => {
  const { project, changed } = await registry.remove(req.userId, req.params.id, Number(req.query.version));
  if (changed) await audit(req, { action: 'project.remove', target: `project:${project.id}` });
  res.json(project);
});

router.put('/projects/:id/devices/:deviceId', authRequired, async (req, res) => {
  res.json(await registry.saveDevice(req.userId, req.params.id, req.params.deviceId, req.body));
});

router.delete('/projects/:id/devices/:deviceId', authRequired, async (req, res) => {
  res.json(await registry.removeDevice(req.userId, req.params.id, req.params.deviceId));
});

module.exports = router;
