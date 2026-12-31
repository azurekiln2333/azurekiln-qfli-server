// Aggregation API routes for the server-hosted Sync Dashboard & Admin Console.
const express = require('express');
const { authRequired } = require('../util');
const { ApiError } = require('../gateway');
const dashboardService = require('../services/dashboard-service');

const router = express.Router();

router.use((_req, res, next) => {
  res.set('Cache-Control', 'no-store');
  next();
});

function requireAdmin(req, _res, next) {
  if (!req.user?.is_admin) {
    return next(new ApiError(403, '需要管理员权限', { errorKey: 'admin.required' }));
  }
  next();
}

router.get('/account-summary', authRequired, async (req, res) => {
  const [storage, relay, quota] = await Promise.all([
    dashboardService.getUserStorageSummary(req.userId),
    dashboardService.getUserRelaySummary(req.userId),
    dashboardService.fetchAccountQuotaSummary({
      userId: req.userId,
      gatewayUserId: req.user?.gateway_user_id,
    }),
  ]);

  const claims = req.gatewayClaims || {};
  res.json({
    user: {
      id: req.userId,
      username: req.user?.username || '',
      nickname: claims.name || claims.nickname || req.user?.username || '',
      isAdmin: Boolean(req.user?.is_admin),
    },
    storage,
    relay,
    quota,
  });
});

router.get('/admin/overview', authRequired, requireAdmin, async (_req, res) => {
  const overview = await dashboardService.getAdminOverview();
  res.json(overview);
});

module.exports = router;
