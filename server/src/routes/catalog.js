import express from 'express';
import { catalogView, scanProviders, sidecarStatus } from '../core/modelCatalog.js';

// Read-only inventory and aggregate status for the dashboard. The route does
// not return provider objects, URLs, headers, or any credential material.
export function createCatalogRouter(app) {
  const router = express.Router();

  function overviewFrom(catalog) {
    const routes = app.cfg.routes || {};
    const providers = app.cfg.providers || [];
    const providerById = new Map(providers.map((p) => [p.id, p]));
    const health = app.health.snapshot();
    const healthy = new Set();
    for (const entry of health) {
      // “健康”必须有过真实成功记录且当前不在冷却；仅仅从未测试、或失败冷却
      // 已到期但尚未重新成功，都不能冒充已验证健康。
      if (!entry.available || !entry.last_success_at
        || (entry.last_failure_at && entry.last_failure_at > entry.last_success_at)) continue;
      const route = routes[entry.model];
      if (Array.isArray(route) && route.some((r) => r.provider_id === entry.provider_id && r.enabled !== false && providerById.has(r.provider_id) && providerById.get(r.provider_id).enabled !== false)) {
        healthy.add(entry.model);
      }
    }
    const routeCount = new Map();
    for (const list of Object.values(routes)) for (const r of (Array.isArray(list) ? list : [])) {
      routeCount.set(r.provider_id, (routeCount.get(r.provider_id) || 0) + 1);
    }
    return {
      counts: {
        providers: providers.length,
        enabled_providers: providers.filter((p) => p.enabled !== false).length,
        registered_models: Object.keys(routes).length,
        upstream_models: catalog.models.length,
        healthy_models: healthy.size,
      },
      registered_models: Object.keys(routes).sort(),
      upstream_models: catalog.models,
      healthy_models: [...healthy].sort(),
      provider_status: providers.map((p) => ({
        id: p.id, name: p.name || p.id, type: p.type, enabled: p.enabled !== false,
        route_count: routeCount.get(p.id) || 0,
        catalog: catalog.by_provider.find((x) => x.provider_id === p.id) || null,
      })),
      runtime: {
        routing_strategy: app.cfg.gateway.routing_strategy || 'priority',
        health_ewma_alpha: app.cfg.gateway.health_ewma_alpha ?? 0.2,
        concurrency: app.concurrencyLimiter?.snapshot?.() || { providers: {}, routes: {} },
        logs: app.logs.status(),
      },
      catalog,
    };
  }

  router.get('/catalog', (req, res) => {
    const active = new Set(app.cfg.providers.filter((p) => p.enabled !== false).map((p) => p.id));
    const catalog = catalogView(app.modelCatalog.entries().filter((entry) => active.has(entry.provider_id)));
    res.json({ ...catalog, overview: overviewFrom(catalog) });
  });

  router.post('/catalog/scan', async (req, res, next) => {
    try {
      const results = await scanProviders(app.cfg.providers);
      const active = new Set(app.cfg.providers.filter((p) => p.enabled !== false).map((p) => p.id));
      const catalog = catalogView(app.modelCatalog.replaceForProviders(results).filter((entry) => active.has(entry.provider_id)));
      res.json({
        scanned_at: results[0]?.entries[0]?.scanned_at || new Date().toISOString(),
        providers: results.map(({ provider_id, ok, models, error }) => ({ provider_id, ok, models, error })),
        ...catalog,
        overview: overviewFrom(catalog),
      });
    } catch (error) { next(error); }
  });

  router.get('/overview', async (req, res, next) => {
    try {
      const active = new Set(app.cfg.providers.filter((p) => p.enabled !== false).map((p) => p.id));
      const catalog = catalogView(app.modelCatalog.entries().filter((entry) => active.has(entry.provider_id)));
      res.json({ ...overviewFrom(catalog), sidecar: await sidecarStatus(app.cfg.providers) });
    } catch (error) { next(error); }
  });

  return router;
}
