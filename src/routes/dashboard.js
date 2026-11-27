import express from 'express';
import { asyncHandler } from '../http/errors.js';
import { loadDashboard, parsePeriods } from '../domain/dashboard.js';

/** GET /api/dashboard?from&to&prevFrom&prevTo - KPIs and recent activity for the caller's own scope. */
export function dashboardRoutes(ctx) {
  const router = express.Router();
  router.get('/dashboard', asyncHandler(async (req, res) => {
    const periods = parsePeriods(req.query);
    const scope = await ctx.scopeFor(req);
    res.json(await loadDashboard(ctx, scope, periods));
  }));
  return router;
}
