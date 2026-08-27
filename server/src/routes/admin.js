import express from 'express';
import { maskKey, PROVIDER_TYPES } from '../config/loader.js';
import {
  chatRequestToCanonical, responsesRequestToCanonical, messagesRequestToCanonical,
} from '../adapters/normalize.js';
import { handleCanonicalRequest } from '../core/handler.js';
import { fetchProviderModels } from '../upstreams/request.js';

export function createAdminRouter(app) {
  const router = express.Router();

  // ---- providers ----
  router.get('/providers', (req, res) => {
    res.json(app.cfg.providers.map(maskProvider));
  });

  router.post('/providers', (req, res) => {
    const p = req.body;
    if (!p.id || !PROVIDER_TYPES.includes(p.type) || !p.base_url) {
      return res.status(400).json({ error: { type: 'invalid_provider', message: 'id/type/base_url 必填，type 需是 ' + PROVIDER_TYPES.join('/') } });
    }
    if (app.cfg.providers.some((x) => x.id === p.id)) {
      return res.status(409).json({ error: { type: 'duplicate_id', message: `provider id "${p.id}" 已存在` } });
    }
    const provider = {
      id: p.id, name: p.name || p.id, type: p.type, base_url: p.base_url,
      api_key: p.api_key || '', enabled: p.enabled !== false,
      timeout_ms: p.timeout_ms || app.cfg.gateway.request_timeout_ms,
      headers: p.headers || {}, paths: p.paths || {},
    };
    app.cfg.providers.push(provider);
    app.saveConfig();
    res.status(201).json(maskProvider(provider));
  });

  router.put('/providers/:id', (req, res) => {
    const idx = app.cfg.providers.findIndex((x) => x.id === req.params.id);
    if (idx === -1) return res.status(404).json({ error: { type: 'not_found' } });
    const existing = app.cfg.providers[idx];
    const patch = req.body || {};
    // api_key 为空字符串表示“不修改”，避免前端回显掩码后误写回
    if (patch.api_key === '') delete patch.api_key;
    app.cfg.providers[idx] = { ...existing, ...patch, id: existing.id };
    app.saveConfig();
    res.json(maskProvider(app.cfg.providers[idx]));
  });

  // 复制一个 provider：同一个中转站常常同时支持多种协议（比如既能走
  // openai-chat 又能走 anthropic-messages），复制时把 base_url/api_key 原样
  // 带过去，只需要在前端改 id 和 type，真实 api_key 全程不经过浏览器。
  router.post('/providers/:id/duplicate', (req, res) => {
    const source = app.cfg.providers.find((x) => x.id === req.params.id);
    if (!source) return res.status(404).json({ error: { type: 'not_found' } });

    const newId = req.body?.id;
    if (!newId) return res.status(400).json({ error: { type: 'invalid_body', message: '需要新的 id' } });
    if (app.cfg.providers.some((x) => x.id === newId)) {
      return res.status(409).json({ error: { type: 'duplicate_id', message: `provider id "${newId}" 已存在` } });
    }
    const newType = req.body?.type;
    if (newType && !PROVIDER_TYPES.includes(newType)) {
      return res.status(400).json({ error: { type: 'invalid_type', message: 'type 需是 ' + PROVIDER_TYPES.join('/') } });
    }

    const copy = {
      ...source,
      id: newId,
      name: req.body?.name || `${source.name} (副本)`,
      type: newType || source.type,
      // 可选覆盖 key：同一中转站多账号（每把 key 能用的模型不同）场景下，
      // 复制后直接换成新 key，省一次编辑；留空则沿用原 key。
      api_key: req.body?.api_key ? String(req.body.api_key) : source.api_key,
      // paths 是按 type 走的固定后缀（chat/responses/messages 三选一），
      // 换了 type 后旧的 paths 覆盖不一定还适用，直接清空让路由用默认路径。
      paths: newType && newType !== source.type ? {} : { ...source.paths },
      headers: { ...source.headers },
    };
    app.cfg.providers.push(copy);
    app.saveConfig();
    res.status(201).json(maskProvider(copy));
  });

  // 用 provider 自己的 key 拉上游模型列表：同一中转站的不同 key 能调的模型
  // 集往往不一样，这个接口让面板直接展示“这把 key 实际能用哪些模型”。
  router.post('/providers/:id/models', async (req, res) => {
    const provider = app.cfg.providers.find((x) => x.id === req.params.id);
    if (!provider) return res.status(404).json({ error: { type: 'not_found', message: `未知 provider: ${req.params.id}` } });
    if (!provider.api_key) return res.status(400).json({ error: { type: 'no_api_key', message: '该 provider 未配置 api_key' } });

    const out = await fetchProviderModels(provider);
    if (!out.ok) {
      return res.status(502).json({
        error: {
          type: out.errorInfo?.kind || 'upstream_error',
          message: out.message || '拉取模型列表失败',
          status: out.status,
          retriable: out.errorInfo?.retriable,
        },
      });
    }
    res.json({ provider_id: provider.id, url: out.url, count: out.models.length, models: out.models });
  });

  router.delete('/providers/:id', (req, res) => {
    const idx = app.cfg.providers.findIndex((x) => x.id === req.params.id);
    if (idx === -1) return res.status(404).json({ error: { type: 'not_found' } });
    app.cfg.providers.splice(idx, 1);
    // 只清掉“因为这次删除而变空”的模型路由，绝不能动那些原本就是空数组的
    // 占位模型（比如用户提前注册了模型名、还没来得及配 provider）。这里曾
    // 经只按“过滤后长度是 0”判断是否删除整条路由，导致删除任意一个
    // provider 时会误删所有跟它毫无关系的空路由条目。
    for (const model of Object.keys(app.cfg.routes)) {
      const before = app.cfg.routes[model];
      if (before.length === 0) continue; // 本来就是空的，不是这次删除造成的
      const after = before.filter((r) => r.provider_id !== req.params.id);
      if (after.length === before.length) continue; // 没引用被删的 provider，不动
      app.cfg.routes[model] = after;
    }
    app.saveConfig();
    res.status(204).end();
  });

  // ---- routes（模型 -> provider 优先级列表） ----
  router.get('/routes', (req, res) => {
    res.json(app.cfg.routes);
  });

  router.put('/routes/:model', (req, res) => {
    const model = req.params.model;
    const list = req.body;
    if (!Array.isArray(list)) {
      return res.status(400).json({ error: { type: 'invalid_body', message: '需要 [{provider_id,priority,enabled}] 数组' } });
    }
    for (const r of list) {
      if (!r.provider_id || !app.cfg.providers.some((p) => p.id === r.provider_id)) {
        return res.status(400).json({ error: { type: 'unknown_provider', message: `未知 provider_id: ${r.provider_id}` } });
      }
    }
    app.cfg.routes[model] = list.map((r, i) => ({
      provider_id: r.provider_id,
      priority: r.priority ?? i + 1,
      enabled: r.enabled !== false,
    }));
    app.saveConfig();
    res.json(app.cfg.routes[model]);
  });

  router.delete('/routes/:model', (req, res) => {
    delete app.cfg.routes[req.params.model];
    app.saveConfig();
    res.status(204).end();
  });

  // ---- health ----
  router.get('/health', (req, res) => {
    res.json(app.health.snapshot());
  });

  router.post('/health/reset', (req, res) => {
    app.health.reset(req.body?.provider_id, req.body?.model);
    res.json(app.health.snapshot());
  });

  // ---- logs ----
  router.get('/logs', (req, res) => {
    // 增量拉取：?after_seq=N 只返回比 N 新的条目（时间正序），
    // 供面板日志流轮询用，避免每次全量传 100+ 条
    if (req.query.after_seq != null) {
      const afterSeq = parseInt(req.query.after_seq, 10) || 0;
      return res.json(app.logs.listSince(afterSeq));
    }
    const limit = Math.min(parseInt(req.query.limit, 10) || 100, app.cfg.gateway.max_log_entries);
    res.json(app.logs.list(limit));
  });

  router.delete('/logs', (req, res) => {
    app.logs.clear();
    res.status(204).end();
  });

  // ---- 一键测试：从面板对某模型按三种客户端协议各发一次非流式探测 ----
  router.post('/test', async (req, res) => {
    const { model, kind = 'chat', prompt = 'Reply with exactly OK', max_tokens = 32 } = req.body || {};
    if (!model) return res.status(400).json({ error: { type: 'invalid_body', message: '需要 model' } });

    let canonical;
    if (kind === 'responses') {
      canonical = responsesRequestToCanonical({ model, input: prompt, max_output_tokens: max_tokens, stream: false });
    } else if (kind === 'messages') {
      canonical = messagesRequestToCanonical({ model, messages: [{ role: 'user', content: prompt }], max_tokens, stream: false });
    } else {
      canonical = chatRequestToCanonical({ model, messages: [{ role: 'user', content: prompt }], max_tokens, stream: false });
    }
    await handleCanonicalRequest({ app, clientKind: kind, canonical, req, res });
  });

  router.get('/config/gateway', (req, res) => {
    const { local_api_key, ...rest } = app.cfg.gateway;
    res.json({ ...rest, local_api_key: maskKey(local_api_key) });
  });

  return router;
}

function maskProvider(p) {
  return { ...p, api_key: maskKey(p.api_key) };
}
