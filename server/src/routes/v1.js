import express from 'express';
import {
  chatRequestToCanonical,
  responsesRequestToCanonical,
  messagesRequestToCanonical,
} from '../adapters/normalize.js';
import { handleCanonicalRequest } from '../core/handler.js';
import { routeUpstream } from '../core/router.js';
import { countTokensUpstream } from '../upstreams/request.js';
import { redactOutbound } from '../security/redact.js';

// count_tokens 的本地估算兜底:按 ~4 字符/token 的经验值粗算,足够支撑
// "这段上下文还剩多少预算"级别的判断,不追求精确。
function estimateTokens(body) {
  let chars = 0;
  const addContent = (c) => {
    if (typeof c === 'string') chars += c.length;
    else if (Array.isArray(c)) {
      for (const b of c) {
        if (typeof b === 'string') chars += b.length;
        else if (b?.text) chars += String(b.text).length;
        else if (b?.content != null) addContent(b.content);
        else chars += JSON.stringify(b ?? '').length;
      }
    } else if (c != null) chars += String(c).length;
  };
  if (body.system) addContent(body.system);
  for (const m of body.messages || []) {
    chars += 8; // 每条消息的框架开销
    addContent(m.content);
  }
  if (body.tools) chars += JSON.stringify(body.tools).length;
  if (body.tool_choice) chars += JSON.stringify(body.tool_choice).length;
  return Math.max(1, Math.ceil(chars / 4) + (body.messages?.length || 0) + (body.tools ? 20 : 0));
}

function validateRequestEnvelope(body, { messages = false } = {}) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return '请求体必须是 JSON 对象';
  }
  if (typeof body.model !== 'string' || !body.model.trim()) {
    return 'model 必须是非空字符串';
  }
  if (messages && !Array.isArray(body.messages)) {
    return 'messages 必须是数组';
  }
  if (body.stream != null && typeof body.stream !== 'boolean') {
    return 'stream 必须是布尔值';
  }
  return null;
}

function rejectInvalidEnvelope(res, message) {
  res.status(400).json({ error: { type: 'invalid_body', message } });
}

export function createV1Router(app) {
  const router = express.Router();

  // Express 4 不处理被 reject 的 Promise：async handler 里抛出的错误不会走到
  // app.js 的兜底错误中间件，而是变成 unhandledRejection，响应永远不写，
  // 客户端一直挂到自己超时。所以每个入口都必须自己兜住。
  function guard(handler) {
    return async (req, res) => {
      try {
        await handler(req, res);
      } catch (err) {
        console.error('[v1] 未捕获异常', err);
        if (res.headersSent) {
          if (!res.writableEnded) res.end();
          return;
        }
        res.status(500).json({
          error: { type: 'internal_error', message: '网关内部错误，请查看服务端日志' },
        });
      }
    };
  }

  router.post('/chat/completions', guard(async (req, res) => {
    const invalid = validateRequestEnvelope(req.body, { messages: true });
    if (invalid) return rejectInvalidEnvelope(res, invalid);
    const canonical = chatRequestToCanonical(req.body);
    await handleCanonicalRequest({ app, clientKind: 'chat', canonical, req, res });
  }));

  router.post('/responses', guard(async (req, res) => {
    const invalid = validateRequestEnvelope(req.body);
    if (invalid) return rejectInvalidEnvelope(res, invalid);
    const canonical = responsesRequestToCanonical(req.body);
    await handleCanonicalRequest({ app, clientKind: 'responses', canonical, req, res });
  }));

  // Anthropic Messages 兼容入口。注意 max_tokens 是 Anthropic 的必填字段：
  // 客户端未给出时，网关会用 gateway.default_max_tokens（路由级
  // default_max_tokens 优先）兜底。上下文窗口不由网关管理，超限由上游报错。
  router.post('/messages', guard(async (req, res) => {
    const invalid = validateRequestEnvelope(req.body, { messages: true });
    if (invalid) return rejectInvalidEnvelope(res, invalid);
    const canonical = messagesRequestToCanonical(req.body);
    await handleCanonicalRequest({ app, clientKind: 'messages', canonical, req, res });
  }));

  // ---- 定点入口：把请求强制发给某个 provider，不走优先级/健康度/故障转移 ----
  //
  // 存在的理由是"验证"而不是"调用"：中转站声称提供某模型、实际可能接的是
  // 另一个，而普通请求按优先级打到哪条上游并不确定，检测结果因此掺了噪音。
  // 这三条路由让检测能钉住单个 provider，回答"这条上游到底给的是什么"。
  //
  // 定点身份是「站点 + 上游模型」：同一站点可以在一个网关模型下挂多个
  // upstream_model（agent2api→hy4flash 与 agent2api→deepseek），只钉 provider
  // 仍然会打到不确定的那一条。上游模型用**路径段**而不是 query 指定：
  // 指纹检测 CLI（lmfpd）会校验 base URL 不允许带 query，但会保留路径再追加
  // 端点，所以 /v1/pin/<providerId>/u/<upstream_model> 是它能表达的唯一形状。
  //
  // 路径形状刻意与常规端点同构（/pin/<providerId>/chat/completions 等），
  // 因为指纹检测 CLI 会把 base URL 的路径保留下来再追加端点：把 base URL
  // 设成 http://127.0.0.1:<port>/v1/pin/<providerId>/u/<upstream_model>，
  // 它就会落到这里。旧的 /v1/pin/<providerId>（靠 ?upstream_model=）继续保留，
  // 兼容手工 curl 与既有调用方。
  //
  // 仍然走 localAuth（/v1 统一鉴权），且 provider 必须真的在该模型的路由里、
  // 指定的上游模型必须真的挂在该 provider 下，否则发出去的上游模型名可能与
  // 实际配置不符，检测结论会误导人。
  function pinHandler(clientKind, { messages = false } = {}) {
    return guard(async (req, res) => {
      const invalid = validateRequestEnvelope(req.body, { messages });
      if (invalid) return rejectInvalidEnvelope(res, invalid);
      const providerId = String(req.params.providerId || '');
      const model = req.body.model;
      // 上游模型来源：路径段（指纹检测用）优先于 query（老调用方兼容）。
      // Express 已解码路径参数，zai%2Fglm-5.3 到这里就是 zai/glm-5.3。
      const pathUpstream = typeof req.params.upstreamModel === 'string' && req.params.upstreamModel
        ? req.params.upstreamModel : null;
      const queryUpstream = typeof req.query.upstream_model === 'string' && req.query.upstream_model
        ? req.query.upstream_model : null;
      const wantUpstream = pathUpstream || queryUpstream;
      if (pathUpstream && queryUpstream && pathUpstream !== queryUpstream) {
        return res.status(400).json({
          error: { type: 'invalid_upstream', message: '路径里的上游模型与 upstream_model 查询参数不一致' },
        });
      }
      const provider = app.cfg.providers.find((p) => p.id === providerId);
      if (!provider) {
        return res.status(404).json({ error: { type: 'unknown_provider', message: `未知 provider：${providerId}` } });
      }
      if (provider.enabled === false) {
        return res.status(409).json({ error: { type: 'provider_disabled', message: `provider "${providerId}" 已禁用` } });
      }
      const route = Object.hasOwn(app.cfg.routes, model) ? app.cfg.routes[model] : null;
      if (!Array.isArray(route) || !route.some((entry) => entry?.provider_id === providerId)) {
        return res.status(400).json({
          error: { type: 'invalid_provider', message: `provider "${providerId}" 不属于模型 "${model}" 的路由` },
        });
      }
      // provider 在路由里，但指定的上游模型不在：这是上游身份错误，不是
      // provider 配置错误，单独报 invalid_upstream，别让调用方去查路由。
      if (wantUpstream != null && !route.some((entry) => entry?.provider_id === providerId
        && routeUpstream(model, entry) === wantUpstream)) {
        return res.status(400).json({
          error: {
            type: 'invalid_upstream',
            message: `provider "${providerId}" 在模型 "${model}" 下没有上游模型 "${wantUpstream}"`,
          },
        });
      }
      const toCanonical = { chat: chatRequestToCanonical, responses: responsesRequestToCanonical, messages: messagesRequestToCanonical }[clientKind];
      const canonical = toCanonical(req.body);
      await handleCanonicalRequest({ app, clientKind, canonical, req, res, providerId, pinUpstream: wantUpstream });
    });
  }

  router.post('/pin/:providerId/chat/completions', pinHandler('chat', { messages: true }));
  router.post('/pin/:providerId/responses', pinHandler('responses'));
  router.post('/pin/:providerId/messages', pinHandler('messages', { messages: true }));
  // 路径段指定上游模型（指纹检测的唯一可用形状：CLI 不允许 base URL 带 query）
  router.post('/pin/:providerId/u/:upstreamModel/chat/completions', pinHandler('chat', { messages: true }));
  router.post('/pin/:providerId/u/:upstreamModel/responses', pinHandler('responses'));
  router.post('/pin/:providerId/u/:upstreamModel/messages', pinHandler('messages', { messages: true }));

  // 聚合展示所有 routes 里出现过的模型 ID（不代表全部可用，只是已注册）。
  // 形状是 [OI] 与 Anthropic 的混合体：[OI] 客户端读 id/object，
  // Anthropic SDK 的 models.list 要求 data[].type === 'model' 和 display_name ——
  // 同一份响应两边都能解析，避免按客户端协议再分叉一个端点。
  router.get('/models', (req, res) => {
    const ids = Object.keys(app.cfg.routes);
    const now = new Date().toISOString();
    res.json({
      object: 'list',
      data: ids.map((id) => ({ id, object: 'model', type: 'model', display_name: id, created_at: now })),
    });
  });

  // Anthropic 专属端点（Claude Code 会调）：优先转发给该模型的
  // anthropic-messages 上游精确计数；没有可用上游或上游失败时，退回本地
  // 字符长度估算（按 ~4 字符/token 的经验值），保证端点永远有合理答案。
  router.post('/messages/count_tokens', guard(async (req, res) => {
    const body = req.body || {};
    const invalid = validateRequestEnvelope(body, { messages: true });
    if (invalid) return rejectInvalidEnvelope(res, invalid);
    const route = Object.hasOwn(app.cfg.routes, body.model) ? app.cfg.routes[body.model] : null;
    const providers = (Array.isArray(route) ? route : [])
      .filter((r) => r.enabled !== false)
      .map((r) => app.cfg.providers.find((p) => p.id === r.provider_id))
      .filter((p) => p && p.enabled && p.type === 'anthropic-messages');

    for (const provider of providers) {
      // count_tokens 也会把完整 messages 发到上游 —— 它一样是一条出站请求，
      // 一样会把明文 key 送到中转站。脱敏口径必须和 /v1/messages 完全一致，
      // 否则客户端换个端点就能绕过过滤器。
      const guarded = redactOutbound(body, { provider, gateway: app.cfg.gateway });
      if (guarded.stats?.hits) {
        app.logs.add({
          type: 'count_tokens_redacted',
          final_status: 200,
          provider_id: provider.id,
          redacted_hits: guarded.stats.hits,
          redacted_kinds: guarded.stats.kinds,
        });
      }
      const out = await countTokensUpstream(provider, guarded.body);
      if (out.ok) return res.json({ input_tokens: out.input_tokens });
    }
    return res.json({ input_tokens: estimateTokens(body) });
  }));

  return router;
}
