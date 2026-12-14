import express from 'express';
import { API_BY_TYPE } from '../core/fingerprint.js';
import { routeUpstream } from '../core/router.js';

// 检测目标解析：检测必须打回网关自己的回环入口，走的才是网关真实转发链路
// （含 sidecar、代理、协议适配），而不是另起一份外部配置。
//
// 定点检测靠 /v1/pin/<providerId> 这个只走单 provider 的入口实现（见 routes/v1.js）。
// 同一站点在一个网关模型下可以挂多个 upstream_model，此时身份是「站点 + 上游
// 模型」，base URL 必须带上 /u/<upstream_model> 路径段：lmfpd 会拒绝带 query 的
// base URL，但会保留路径再追加 /chat/completions 之类的端点。
//
// 读的是调用时的 app.cfg，因此热重载后新配置立即生效。
export function createTargetResolver(app) {
  return function resolveTarget({ model, providerId, upstreamModel = null }) {
    const { host, port, local_api_key: apiKey } = app.cfg.gateway;
    const dialHost = host === '0.0.0.0' ? '127.0.0.1' : host;
    const entries = routeEntries(app, model);
    if (providerId) {
      const mine = entries.filter((x) => x.provider.id === providerId);
      if (mine.length === 0) return null;
      // 解析真正要钉住的那一条：指定上游就精确匹配；没指定且该站点只有一条
      // 时用它；没指定又有多条时无法确定身份，返回 null 让调用方报错。
      const hit = upstreamModel
        ? mine.find((x) => routeUpstream(model, x.route) === upstreamModel)
        : (mine.length === 1 ? mine[0] : null);
      if (!hit) return null;
      const upstream = routeUpstream(model, hit.route);
      // 只有一条且上游名就等于网关 ID 时保留旧形状 /v1/pin/<providerId>；
      // 其余一律带 /u/<上游> 路径段，避免 /v1/pin/<providerId> 被 handler
      // 取成「该站点第一条」而钉错上游。
      const baseUrl = mine.length === 1 && upstream === model
        ? `http://${dialHost}:${port}/v1/pin/${encodeURIComponent(providerId)}`
        : `http://${dialHost}:${port}/v1/pin/${encodeURIComponent(providerId)}/u/${encodeURIComponent(upstream)}`;
      return {
        baseUrl,
        apiKey,
        kind: API_BY_TYPE[hit.provider.type] || 'cc',
        upstreamModel: upstream,
      };
    }
    if (entries.length === 0) return null;
    // 自动模式：不指定 provider，走网关默认的优先级/故障转移。协议按候选里
    // 最通用的那种选——chat 覆盖面最广，混排时优先它，免得用 anthropic 协议
    // 去敲 openai 上游。
    const kinds = new Set(entries.map((x) => API_BY_TYPE[x.provider.type]).filter(Boolean));
    const kind = kinds.has('cc') ? 'cc' : [...kinds][0] || 'cc';
    return { baseUrl: `http://${dialHost}:${port}/v1`, apiKey, kind, upstreamModel: null };
  };
}

function routeEntries(app, model) {
  const route = Object.hasOwn(app.cfg.routes, model) ? app.cfg.routes[model] : null;
  return (Array.isArray(route) ? route : [])
    .filter((r) => r?.enabled !== false)
    .map((r) => ({ route: r, provider: app.cfg.providers.find((p) => p.id === r.provider_id) }))
    .filter((x) => x.provider && x.provider.enabled !== false);
}

// 模型下每个可检测目标的可检测性，供面板决定下拉框里哪些项可选。
// 一个路由条目就是一条独立目标：同一 provider 挂了两个 upstream_model 时
// 会出现两行，各自带自己的 upstream_model，面板可分别选择、分别检测。
// 完全重复的条目（同 provider、同上游）只留一条，避免下拉框里出现两个
// target_id 相同的选项。
export function describeTargets(app, model) {
  const route = Object.hasOwn(app.cfg.routes, model) ? app.cfg.routes[model] : null;
  const seen = new Set();
  const targets = [];
  for (const entry of Array.isArray(route) ? route : []) {
    if (!entry) continue;
    const provider = app.cfg.providers.find((p) => p.id === entry.provider_id);
    const kind = provider ? API_BY_TYPE[provider.type] : null;
    const enabled = entry.enabled !== false && provider?.enabled !== false;
    const upstream = routeUpstream(model, entry);
    // 稳定身份：同一 provider 多上游时用它区分下拉项
    const targetId = `${entry.provider_id}::${upstream}`;
    if (seen.has(targetId)) continue;
    seen.add(targetId);
    targets.push({
      provider_id: entry.provider_id,
      provider_name: provider?.name || entry.provider_id,
      type: provider?.type || null,
      priority: entry.priority ?? null,
      // 该目标实际发往上游的模型名；与网关模型 ID 相同时表示未做映射
      upstream_model: upstream,
      upstream_mapped: upstream !== model,
      enabled,
      supported: Boolean(kind) && enabled,
      target_id: targetId,
    });
  }
  return targets;
}

export function createFingerprintRouter(app) {
  const router = express.Router();
  const runner = app.fingerprint;

  function guard(handler) {
    return (req, res, next) => {
      Promise.resolve().then(() => handler(req, res, next)).catch(next);
    };
  }

  router.get('/fingerprint', (req, res) => {
    res.json({
      enabled: app.cfg.gateway.fingerprint_enabled !== false,
      status: runner.status(),
      runs: runner.runs(),
      models: Object.keys(app.cfg.routes).sort(),
    });
  });

  // 面板选中模型后拉它的 provider 列表，用于定点检测的下拉框。
  router.get('/fingerprint/targets', (req, res) => {
    const model = typeof req.query.model === 'string' ? req.query.model : '';
    if (!model || !Object.hasOwn(app.cfg.routes, model)) {
      return res.status(404).json({ error: { type: 'model_not_found', message: '请选择已注册的模型' } });
    }
    res.json({ model, targets: describeTargets(app, model) });
  });

  router.post('/fingerprint/run', guard(async (req, res) => {
    if (app.cfg.gateway.fingerprint_enabled === false) {
      return res.status(409).json({
        error: { type: 'fingerprint_disabled', message: '指纹检测已关闭（gateway.fingerprint_enabled = false）' },
      });
    }
    const body = req.body || {};
    const model = typeof body.model === 'string' ? body.model.trim() : '';
    if (!model) {
      return res.status(400).json({ error: { type: 'invalid_body', message: 'model 必须是非空字符串' } });
    }
    if (!Object.hasOwn(app.cfg.routes, model)) {
      return res.status(404).json({ error: { type: 'model_not_found', message: `模型 "${model}" 未注册路由` } });
    }
    const providerId = typeof body.provider_id === 'string' && body.provider_id ? body.provider_id : null;
    // upstream_model：同一站点在该模型下挂了多个上游时，指定检测哪一条。
    // 不传时沿用旧行为（该站点在路由里的第一条），但会在运行记录里写清到底
    // 钉的是哪个上游，免得事后看记录分不清检测的究竟是哪条链路。
    const requestedUpstream = typeof body.upstream_model === 'string' && body.upstream_model
      ? body.upstream_model : null;
    let upstreamModel = null;
    if (providerId) {
      const targets = describeTargets(app, model);
      const mine = targets.filter((t) => t.provider_id === providerId);
      const target = requestedUpstream
        ? mine.find((t) => t.upstream_model === requestedUpstream)
        : mine[0];
      if (!target) {
        if (requestedUpstream) {
          return res.status(400).json({
            error: {
              type: 'invalid_upstream',
              message: `provider "${providerId}" 在模型 "${model}" 下没有上游模型 "${requestedUpstream}"`,
            },
          });
        }
        return res.status(400).json({ error: { type: 'invalid_provider', message: `provider "${providerId}" 不属于模型 "${model}" 的路由` } });
      }
      if (!target.supported) {
        return res.status(400).json({ error: { type: 'unsupported_provider', message: `provider "${providerId}" 当前不可检测（已禁用或类型不支持）` } });
      }
      upstreamModel = target.upstream_model;
    }
    if (!app.cfg.gateway.local_api_key) {
      return res.status(409).json({
        error: { type: 'local_key_required', message: '检测需要网关的 local_api_key 才能回调自身 /v1 入口，请先在设置里配置' },
      });
    }

    const record = await runner.run({
      model,
      providerId,
      upstreamModel,
      rounds: body.rounds,
      count: body.count,
      tokenizer: body.tokenizer,
      timeoutSeconds: body.timeout_seconds,
    });
    app.logs.add({
      type: 'fingerprint_run', final_status: 200, model,
      provider_id: providerId || undefined,
      upstream_model: record.upstream_model || undefined,
      run_id: record.id,
    });
    res.json({ run: record });
  }));

  router.post('/fingerprint/runs/:id/cancel', (req, res) => {
    if (!runner.cancel(String(req.params.id || ''))) {
      return res.status(409).json({ error: { type: 'not_cancellable', message: '该检测不在运行或排队中' } });
    }
    res.json({ ok: true });
  });

  router.delete('/fingerprint/runs', (req, res) => {
    runner.clear();
    res.json({ ok: true });
  });

  return router;
}
