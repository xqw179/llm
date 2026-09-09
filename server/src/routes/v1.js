import express from 'express';
import {
  chatRequestToCanonical,
  responsesRequestToCanonical,
  messagesRequestToCanonical,
} from '../adapters/normalize.js';
import { handleCanonicalRequest } from '../core/handler.js';
import { countTokensUpstream } from '../upstreams/request.js';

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

  // 聚合展示所有 routes 里出现过的模型 ID（不代表全部可用，只是已注册）。
  // 形状是 OpenAI 与 Anthropic 的混合体：OpenAI 客户端读 id/object，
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
      const out = await countTokensUpstream(provider, body);
      if (out.ok) return res.json({ input_tokens: out.input_tokens });
    }
    return res.json({ input_tokens: estimateTokens(body) });
  }));

  return router;
}
