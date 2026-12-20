// 远程电脑账号绑定的 QFLI 侧接口：签发短期 grant + 服务端 introspection。
const express = require('express');
const { authRequired } = require('../util');
const { realnameRequired } = require('../client-context');
const { ApiError } = require('../gateway');
const grants = require('../relay-grants');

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

module.exports = router;
