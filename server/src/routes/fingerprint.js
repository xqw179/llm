import express from 'express';
import { API_BY_TYPE } from '../core/fingerprint.js';

// 检测目标解析：检测必须打回网关自己的回环入口，走的才是网关真实转发链路
// （含 sidecar、代理、协议适配），而不是另起一份外部配置。
// 定点检测靠 /v1/pin/<providerId> 这个只走单 provider 的入口实现（见 routes/v1.js）。
//
// 读的是调用时的 app.cfg，因此热重载后新配置立即生效。
export function createTargetResolver(app) {
  return function resolveTarget({ model, providerId }) {
    const { host, port, local_api_key: apiKey } = app.cfg.gateway;
    const dialHost = host === '0.0.0.0' ? '127.0.0.1' : host;
    const entries = routeEntries(app, model);
    if (providerId) {
      const hit = entries.find((x) => x.provider.id === providerId);
      if (!hit) return null;
      return {
        baseUrl: `http://${dialHost}:${port}/v1/pin/${encodeURIComponent(providerId)}`,
        apiKey,
        kind: API_BY_TYPE[hit.provider.type] || 'cc',
      };
    }
    if (entries.length === 0) return null;
    // 自动模式：不指定 provider，走网关默认的优先级/故障转移。协议按候选里
    // 最通用的那种选——chat 覆盖面最广，混排时优先它，免得用 anthropic 协议
    // 去敲 openai 上游。
    const kinds = new Set(entries.map((x) => API_BY_TYPE[x.provider.type]).filter(Boolean));
    const kind = kinds.has('cc') ? 'cc' : [...kinds][0] || 'cc';
    return { baseUrl: `http://${dialHost}:${port}/v1`, apiKey, kind };
  };
}

function routeEntries(app, model) {
  const route = Object.hasOwn(app.cfg.routes, model) ? app.cfg.routes[model] : null;
  return (Array.isArray(route) ? route : [])
    .filter((r) => r?.enabled !== false)
    .map((r) => ({ route: r, provider: app.cfg.providers.find((p) => p.id === r.provider_id) }))
    .filter((x) => x.provider && x.provider.enabled !== false);
}

// 模型下每个 provider 的可检测性，供面板决定下拉框里哪些项可选。
export function describeTargets(app, model) {
  const route = Object.hasOwn(app.cfg.routes, model) ? app.cfg.routes[model] : null;
  return (Array.isArray(route) ? route : []).map((entry) => {
    const provider = app.cfg.providers.find((p) => p.id === entry.provider_id);
    const kind = provider ? API_BY_TYPE[provider.type] : null;
    const enabled = entry.enabled !== false && provider?.enabled !== false;
    return {
      provider_id: entry.provider_id,
      provider_name: provider?.name || entry.provider_id,
      type: provider?.type || null,
      priority: entry.priority ?? null,
      enabled,
      supported: Boolean(kind) && enabled,
    };
  });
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
    if (providerId) {
      const target = describeTargets(app, model).find((t) => t.provider_id === providerId);
      if (!target) {
        return res.status(400).json({ error: { type: 'invalid_provider', message: `provider "${providerId}" 不属于模型 "${model}" 的路由` } });
      }
      if (!target.supported) {
        return res.status(400).json({ error: { type: 'unsupported_provider', message: `provider "${providerId}" 当前不可检测（已禁用或类型不支持）` } });
      }
    }
    if (!app.cfg.gateway.local_api_key) {
      return res.status(409).json({
        error: { type: 'local_key_required', message: '检测需要网关的 local_api_key 才能回调自身 /v1 入口，请先在设置里配置' },
      });
    }

    const record = await runner.run({
      model,
      providerId,
      rounds: body.rounds,
      count: body.count,
      tokenizer: body.tokenizer,
      timeoutSeconds: body.timeout_seconds,
    });
    app.logs.add({ type: 'fingerprint_run', final_status: 200, model, provider_id: providerId || undefined, run_id: record.id });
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
