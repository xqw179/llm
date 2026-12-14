import express from 'express';
import { catalogView, scanProviders, sidecarStatus } from '../core/modelCatalog.js';
import { previewRoute } from '../core/router.js';
import { healthAlerts, healthEntryMatchesRoute, routeRedundancy } from '../core/healthReport.js';

// Read-only inventory and aggregate status for the dashboard. The route does
// not return provider objects, URLs, headers, or any credential material.
export function createCatalogRouter(app) {
  const router = express.Router();

  function overviewFrom(catalog) {
    const routes = app.cfg.routes || {};
    const providers = app.cfg.providers || [];
    const providerById = new Map(providers.map((p) => [p.id, p]));
    const health = app.health.snapshot();
    // 现役路由条目：enabled 且 provider 存在并启用。健康判定与孤儿过滤都用它，
    // 避免「另一个上游的旧记录」或「已删除条目」混进可信度。
    const activeRoutes = (model) => (Array.isArray(routes[model]) ? routes[model] : [])
      .filter((r) => r && r.enabled !== false && providerById.has(r.provider_id)
        && providerById.get(r.provider_id).enabled !== false);
    const liveHealth = health.filter((entry) => healthEntryMatchesRoute(entry, activeRoutes(entry.model)));
    const healthy = new Set();
    // 按上游身份记一份已验证条目，供路由页标出「这一条上游被验证过」。
    // 模型级 healthy 只回答"该模型至少有一条上游可用"，回答不了"是哪一条"。
    const healthyRoutes = new Map();
    for (const entry of liveHealth) {
      // “健康”必须有过真实成功记录且当前不在冷却；仅仅从未测试、或失败冷却
      // 已到期但尚未重新成功，都不能冒充已验证健康。
      // 必须精确到 upstream_model：同一站点下另一个上游模型的成功记录不能
      // 替这一条背书，否则同 provider 双上游时两个条目会一起被标成 verified。
      if (!entry.available || !entry.last_success_at
        || (entry.last_failure_at && entry.last_failure_at > entry.last_success_at)) continue;
      healthy.add(entry.model);
      const list = healthyRoutes.get(entry.model) || [];
      list.push({
        provider_id: entry.provider_id,
        upstream_model: entry.upstream_model || entry.model,
        last_success_at: entry.last_success_at,
      });
      healthyRoutes.set(entry.model, list);
    }
    const routeCount = new Map();
    for (const list of Object.values(routes)) for (const r of (Array.isArray(list) ? list : [])) {
      routeCount.set(r.provider_id, (routeCount.get(r.provider_id) || 0) + 1);
    }
    const registeredModels = Object.keys(routes).sort();
    const upstream = new Set(catalog.models);
    const allModels = [...new Set([...registeredModels, ...catalog.models, ...healthy])].sort();
    const modelTrust = allModels.map((model) => {
      // 只看仍挂在路由上的健康条目：改掉 / 删掉的上游留下的失败记录是孤儿，
      // 不该长期把模型标成 recent_failure。
      const modelHealth = liveHealth.filter((entry) => entry.model === model);
      const recentFailure = modelHealth.some((entry) => entry.last_failure_at
        && (!entry.last_success_at || entry.last_failure_at > entry.last_success_at));
      const trustLevel = healthy.has(model) ? 'verified'
        : upstream.has(model) ? 'declared'
          : registeredModels.includes(model) ? 'registered' : 'unknown';
      return {
        model, trust_level: trustLevel, registered: registeredModels.includes(model),
        declared: upstream.has(model), verified: healthy.has(model), recent_failure: recentFailure,
      };
    });
    return {
      counts: {
        providers: providers.length,
        enabled_providers: providers.filter((p) => p.enabled !== false).length,
        registered_models: registeredModels.length,
        upstream_models: catalog.models.length,
        healthy_models: healthy.size,
      },
      registered_models: registeredModels,
      upstream_models: catalog.models,
      healthy_models: [...healthy].sort(),
      // 模型级 healthy 只说明"至少一条上游可用"；这里给出被验证的具体上游，
      // 同站点多上游时面板才能指出是哪一条真的通了。
      healthy_routes: [...healthyRoutes.entries()]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([model, items]) => ({
          model,
          targets: items.sort((a, b) => a.provider_id.localeCompare(b.provider_id)
            || a.upstream_model.localeCompare(b.upstream_model)),
        })),
      model_trust: modelTrust,
      // 两个"体检"结论：一直失败的组合、没有兜底的模型。首页用它们做横幅，
      // 诊断包用同一份数据，避免两处口径分叉。
      health_alerts: healthAlerts(health, routes),
      redundancy: routeRedundancy(app.cfg),
      routing_previews: registeredModels.map((model) => previewRoute(app.cfg, app.health, model)),
      provider_status: providers.map((p) => ({
        id: p.id, name: p.name || p.id, type: p.type, enabled: p.enabled !== false,
        route_count: routeCount.get(p.id) || 0,
        catalog: catalog.by_provider.find((x) => x.provider_id === p.id) || null,
      })),
      runtime: {
        routing_strategy: app.cfg.gateway.routing_strategy || 'priority',
        routing_profile: app.cfg.gateway.routing_profile || 'balanced',
        routing_exploration_interval: app.cfg.gateway.routing_exploration_interval ?? 20,
        catalog_scheduler: app.catalogScheduler?.status?.() || null,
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
    res.json({
      ...catalog,
      events: app.modelCatalog.events?.().slice(-100).reverse() || [],
      scheduler: app.catalogScheduler?.status?.() || null,
      overview: overviewFrom(catalog),
    });
  });

  router.get('/catalog/history', (req, res) => {
    const limit = Math.min(200, Math.max(1, Number.parseInt(req.query.limit, 10) || 50));
    const providerId = typeof req.query.provider_id === 'string' ? req.query.provider_id : null;
    const active = new Set(app.cfg.providers.map((provider) => provider.id));
    const events = (app.modelCatalog.events?.() || [])
      .filter((event) => active.has(event.provider_id) && (!providerId || event.provider_id === providerId))
      .slice(-limit).reverse();
    res.json({ events, count: events.length });
  });

  router.get('/catalog/settings', (req, res) => {
    res.json({
      enabled: app.cfg.gateway.catalog_auto_scan_enabled === true,
      interval_minutes: app.cfg.gateway.catalog_scan_interval_minutes ?? 360,
      scheduler: app.catalogScheduler?.status?.() || null,
    });
  });

  router.put('/catalog/settings', (req, res) => {
    const enabled = req.body?.enabled;
    const intervalMinutes = req.body?.interval_minutes;
    if (typeof enabled !== 'boolean' || !Number.isInteger(intervalMinutes)
        || intervalMinutes < 5 || intervalMinutes > 10080) {
      return res.status(400).json({
        error: { type: 'invalid_catalog_settings', message: 'enabled 必须是布尔值，interval_minutes 必须是 5-10080 的整数' },
      });
    }
    const previous = {
      enabled: app.cfg.gateway.catalog_auto_scan_enabled,
      interval: app.cfg.gateway.catalog_scan_interval_minutes,
    };
    try {
      app.cfg.gateway.catalog_auto_scan_enabled = enabled;
      app.cfg.gateway.catalog_scan_interval_minutes = intervalMinutes;
      app.saveConfig();
      app.catalogScheduler?.updateConfig?.();
      res.json({ enabled, interval_minutes: intervalMinutes, scheduler: app.catalogScheduler?.status?.() || null });
    } catch (error) {
      app.cfg.gateway.catalog_auto_scan_enabled = previous.enabled;
      app.cfg.gateway.catalog_scan_interval_minutes = previous.interval;
      app.catalogScheduler?.updateConfig?.();
      throw error;
    }
  });

  router.post('/catalog/scan', async (req, res, next) => {
    try {
      const run = await app.catalogScheduler.runNow({ automatic: false });
      const results = run.results || [];
      const active = new Set(app.cfg.providers.filter((p) => p.enabled !== false).map((p) => p.id));
      const catalog = catalogView(app.modelCatalog.entries().filter((entry) => active.has(entry.provider_id)));
      res.json({
        scanned_at: results[0]?.entries[0]?.scanned_at || new Date().toISOString(),
        providers: results.map(({ provider_id, ok, models, error }) => ({ provider_id, ok, models, error })),
        ...catalog,
        events: app.modelCatalog.events?.().slice(-100).reverse() || [],
        scheduler: app.catalogScheduler.status(),
        overview: overviewFrom(catalog),
      });
    } catch (error) { next(error); }
  });

  // 单 provider 重扫：一个站点失败（Key 过期、网关抽风）时不必全站重跑。
  // 复用 scanProviders + replaceForProviders，只替换该 provider 的目录条目。
  router.post('/catalog/scan/:providerId', async (req, res, next) => {
    try {
      const providerId = String(req.params.providerId || '');
      const provider = app.cfg.providers.find((p) => p.id === providerId);
      if (!provider) {
        return res.status(404).json({ error: { type: 'provider_not_found', message: `未找到 provider：${providerId}` } });
      }
      if (provider.enabled === false) {
        return res.status(409).json({ error: { type: 'provider_disabled', message: `${providerId} 已禁用，不参与扫描` } });
      }
      const results = await scanProviders([provider]);
      const result = results[0] || { provider_id: providerId, ok: false, models: [], error: 'no result' };
      const entries = app.modelCatalog.replaceForProviders(results, {
        source: 'manual-single',
        scannedAt: result.scanned_at,
      });
      const catalog = catalogView(entries.filter((entry) => app.cfg.providers
        .filter((p) => p.enabled !== false).some((p) => p.id === entry.provider_id)));
      res.json({
        scanned_at: result.scanned_at || new Date().toISOString(),
        providers: [result],
        ...catalog,
        events: app.modelCatalog.events?.().slice(-100).reverse() || [],
        scheduler: app.catalogScheduler.status(),
        overview: overviewFrom(catalog),
      });
    } catch (error) { next(error); }
  });

  router.get('/overview', async (req, res, next) => {
    try {
      const active = new Set(app.cfg.providers.filter((p) => p.enabled !== false).map((p) => p.id));
      const catalog = catalogView(app.modelCatalog.entries().filter((entry) => active.has(entry.provider_id)));
      res.json({
        ...overviewFrom(catalog),
        catalog: {
          ...catalog,
          events: app.modelCatalog.events?.().slice(-50).reverse() || [],
        },
        sidecar: await sidecarStatus(app.cfg.providers),
      });
    } catch (error) { next(error); }
  });

  router.get('/routing/preview', (req, res) => {
    const model = typeof req.query.model === 'string' ? req.query.model : '';
    if (!model || !Object.hasOwn(app.cfg.routes || {}, model)) {
      return res.status(404).json({ error: { type: 'model_not_found', message: '请选择已注册的模型' } });
    }
    res.json(previewRoute(app.cfg, app.health, model));
  });

  return router;
}
