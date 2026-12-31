// 远程电脑账号绑定的 QFLI 侧接口：签发短期 grant + 服务端 introspection + 多设备元数据登记。
const express = require('express');
const { authRequired } = require('../util');
const { realnameRequired, hasVerifiedPhone } = require('../client-context');
const { ApiError } = require('../gateway');
const grants = require('../relay-grants');
const devices = require('../relay-devices');

const router = express.Router();

router.post('/grants', authRequired, realnameRequired, async (req, res) => {
  const cfg = grants.configuration();
  if (!grants.allowMint(req.userId)) {
    throw new ApiError(429, 'relay 授权请求过于频繁，请稍后再试', {
      errorKey: 'relay.rate_limited',
      retryAfter: 60,
    });
  }
  grants.audienceAndScope(req.body);

  const result = await grants.mintGrant({
    userId: req.userId,
    sessionId: req.authSession.id,
    gatewayUserId: req.authSession.gateway_user_id,
    issuer: cfg.issuer,
    name: grants.displayName(req.gatewayClaims),
  });
  grants.logMint(result);
  res.json(result);
});

router.post('/introspect', async (req, res) => {
  const cfg = grants.configuration();
  if (!grants.authorizeClient(req, cfg)) {
    res.set('WWW-Authenticate', 'Basic realm="qfli-relay"');
    throw new ApiError(401, 'relay 客户端认证失败', { errorKey: 'relay.client_auth_failed' });
  }
  if (!grants.allowIntrospect(cfg.clientId)) {
    throw new ApiError(429, 'relay introspection 请求过于频繁，请稍后再试', {
      errorKey: 'relay.rate_limited',
      retryAfter: 60,
    });
  }

  const result = await grants.introspectGrant(grants.grantFromBody(req.body));
  grants.logIntrospect(result);
  if (!result) return res.json({ active: false });
  res.json(result);
});

// 非破坏性 Relay 就绪与状态探测：不消费单次 grant，只返回配置状态、活跃票据摘要与用户设备状态。
router.get('/status', authRequired, async (req, res) => {
  const cfg = grants.safeConfiguration();
  const canMintGrant = cfg.configured && hasVerifiedPhone(req.gatewayClaims);
  const [grantStatus, items] = await Promise.all([
    grants.getActiveGrantStatus(req.userId, req.authSession.id),
    devices.listDevices(req.userId),
  ]);
  const online = items.filter((item) => item.reachability === 'online').length;
  res.json({
    ready: canMintGrant,
    configured: cfg.configured,
    canMintGrant,
    issuer: cfg.issuer,
    audience: grants.AUDIENCE,
    scope: grants.SCOPE,
    grant: grantStatus,
    devices: {
      total: items.length,
      online,
      items: items.map((item) => ({
        deviceId: item.deviceId,
        label: item.label,
        host: item.host,
        platform: item.platform,
        os: item.os,
        reachability: item.reachability,
        lastSeenAt: item.lastSeenAt,
        preferredProjects: item.preferredProjects,
      })),
    },
  });
});

router.get('/devices', authRequired, async (req, res) => {
  const items = await devices.listDevices(req.userId);
  res.json({ items });
});

router.get('/devices/:deviceId', authRequired, async (req, res) => {
  const device = await devices.getDevice(req.userId, req.params.deviceId);
  if (!device) {
    throw new ApiError(404, '设备不存在', { errorKey: 'relay.device_not_found' });
  }
  res.json({ device });
});

router.post('/devices', authRequired, async (req, res) => {
  const { created, device } = await devices.upsertDevice(req.userId, req.body);
  res.status(created ? 201 : 200).json({ device });
});

router.patch('/devices/:deviceId', authRequired, async (req, res) => {
  const device = await devices.patchDevice(req.userId, req.params.deviceId, req.body);
  res.json({ device });
});

router.delete('/devices/:deviceId', authRequired, async (req, res) => {
  const result = await devices.deleteDevice(req.userId, req.params.deviceId);
  res.json(result);
});

module.exports = router;
