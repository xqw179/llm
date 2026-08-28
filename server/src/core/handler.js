import crypto from 'node:crypto';
import { pickCandidates } from './router.js';
import { callProvider } from '../upstreams/request.js';
import { iterateSSE, sseFrame, sseDone } from './sse.js';
import { summarizeBody } from './logger.js';
import {
  canonicalToChatRequest, canonicalToResponsesRequest, canonicalToMessagesRequest,
  chatResponseToCanonical, responsesResponseToCanonical, messagesResponseToCanonical,
  canonicalToChatResponse, canonicalToResponsesResponse, canonicalToMessagesResponse,
} from '../adapters/normalize.js';
import {
  parseChatChunk, parseMessagesEvent, parseResponsesEvent,
  encodeAsChatChunk, encodeAsMessagesEvent, encodeAsResponsesEvent,
  newStreamContext, stashUsage,
} from '../adapters/stream.js';

const REQUEST_ENCODERS = {
  'openai-chat': canonicalToChatRequest,
  'openai-responses': canonicalToResponsesRequest,
  'anthropic-messages': canonicalToMessagesRequest,
};

const RESPONSE_DECODERS = {
  'openai-chat': chatResponseToCanonical,
  'openai-responses': responsesResponseToCanonical,
  'anthropic-messages': messagesResponseToCanonical,
};

const CHUNK_PARSERS = {
  'openai-chat': parseChatChunk,
  'openai-responses': parseResponsesEvent,
  'anthropic-messages': parseMessagesEvent,
};

const CLIENT_ENCODERS = {
  chat: encodeAsChatChunk,
  responses: encodeAsResponsesEvent,
  messages: encodeAsMessagesEvent,
};

// clientKind: 'chat' | 'responses' | 'messages' —— 决定客户端期望的返回协议
export async function handleCanonicalRequest({ app, clientKind, canonical, req, res }) {
  const { cfg, health, logs } = app;
  const model = canonical.model;
  const candidates = pickCandidates(cfg, health, model);

  if (candidates.length === 0) {
    res.status(404).json({
      error: { type: 'no_provider', message: `没有为模型 "${model}" 配置任何 provider（检查 config/providers.json 的 routes）` },
    });
    return;
  }

  const traceId = crypto.randomUUID();
  const attempts = [];
  const startedAt = Date.now();

  for (const provider of candidates) {
    const attemptStart = Date.now();
    const upstreamBody = REQUEST_ENCODERS[provider.type](canonical);

    let result;
    try {
      result = await callProvider(provider, upstreamBody);
    } catch (err) {
      result = { ok: false, network: true, errorInfo: { kind: 'unexpected', retriable: true } };
    }

    if (!result.ok) {
      health.recordFailure(provider.id, model, result.errorInfo?.kind || 'unknown');
      attempts.push({
        provider_id: provider.id,
        status: result.status ?? null,
        kind: result.errorInfo?.kind,
        duration_ms: Date.now() - attemptStart,
      });
      const isLast = provider === candidates[candidates.length - 1];
      if (isLast || !result.errorInfo?.retriable) {
        logs.add({
          trace_id: traceId,
          client_kind: clientKind,
          model,
          attempts,
          final_status: result.status ?? 502,
          duration_ms: Date.now() - startedAt,
          error: result.errorInfo?.kind,
          body_summary: summarizeBody(result.bodyText),
        });
        res.status(mapStatusForClient(result.status, result.errorInfo)).json({
          error: {
            type: result.errorInfo?.kind || 'upstream_error',
            message: `所有可用 provider 均失败，最后一个错误来自 ${provider.id} (${provider.name})`,
            attempts,
          },
        });
        return;
      }
      continue; // 尝试下一个 provider
    }

    // 成功建立上游连接
    if (result.isStream) {
      await forwardStream({
        app, clientKind, providerType: provider.type, providerId: provider.id, model,
        upstreamRes: result.res, req, res, traceId, attempts, startedAt,
      });
      return;
    }

    const json = await result.res.json().catch(() => null);
    if (!json) {
      health.recordFailure(provider.id, model, 'invalid_json');
      attempts.push({ provider_id: provider.id, status: result.status, kind: 'invalid_json' });
      continue;
    }
    health.recordSuccess(provider.id, model);
    const c = RESPONSE_DECODERS[provider.type](json);
    // 上游响应里的 usage.cost 是该次调用的实际成本（USD），merge 等中转会返回。
    // 记进日志用于累计统计——不依赖 mgmt_ management key 就能算出花了多少。
    const cost = typeof json?.usage?.cost === 'number' ? json.usage.cost : null;
    logs.add({
      trace_id: traceId,
      client_kind: clientKind,
      model,
      provider_id: provider.id,
      attempts,
      final_status: 200,
      duration_ms: Date.now() - startedAt,
      cost,
      ...usageLogFields(c.usage),
      body_summary: summarizeBody({ content: c.content?.slice?.(0, 200) }),
    });
    res.status(200).json(encodeClientResponse(clientKind, c));
    return;
  }
}

// 请求日志里的 token 与缓存字段。缓存命中量是判断"提示缓存到底有没有生效"
// 的唯一可观测信号——不记的话面板上只看到耗时，无法区分"没配缓存"和
// "配了但断点位置不对"。零值不写，避免给不支持缓存的上游日志加噪音。
function usageLogFields(usage) {
  if (!usage) return {};
  const out = { input_tokens: usage.input || 0, output_tokens: usage.output || 0 };
  if (usage.cache_read) out.cache_read_tokens = usage.cache_read;
  if (usage.cache_write) out.cache_write_tokens = usage.cache_write;
  return out;
}

function encodeClientResponse(clientKind, c) {
  if (clientKind === 'chat') return canonicalToChatResponse(c);
  if (clientKind === 'responses') return canonicalToResponsesResponse(c);
  return canonicalToMessagesResponse(c);
}

// 只有"真的是上游账号/密钥失效"才折成 502，避免客户端把它误解成
// 本地网关自己的鉴权失败（本地网关鉴权失败也是 401，两者会混淆）。
// Cloudflare 拦截、限流等仍保留上游原始状态码，方便前端/客户端准确诊断。
function mapStatusForClient(upstreamStatus, errorInfo) {
  if (!upstreamStatus) return 502;
  if (errorInfo?.authFailure) return 502;
  return upstreamStatus >= 400 && upstreamStatus < 600 ? upstreamStatus : 502;
}

async function forwardStream({ app, clientKind, providerType, providerId, model, upstreamRes, req, res, traceId, attempts, startedAt }) {
  const { health, logs } = app;
  res.status(200);
  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders?.();

  const ctx = newStreamContext(model);
  const parse = CHUNK_PARSERS[providerType];
  const encode = CLIENT_ENCODERS[clientKind];
  let textLength = 0;
  let doneSent = false;
  let cost = null; // 从流式 finish chunk 的 usage.cost 提取（如果有）

  try {
    for await (const dataStr of iterateSSE(upstreamRes.body)) {
      const delta = parse(dataStr);
      if (!delta || delta.type === 'noop') continue;
      textLength += delta.text?.length || 0;

      // finish delta 带 usage（含 cost），非流式路径在上游 JSON 里拿，流式在这里拿
      if (delta.type === 'finish' && delta.usage?.cost != null) {
        cost = delta.usage.cost;
      }

      // 只报告 usage 的前置事件（Anthropic message_start 的输入侧 + 缓存明细）：
      // 暂存起来等收尾时合并，本身不产生任何客户端事件。
      if (delta.type === 'usage') {
        stashUsage(delta, ctx);
        continue;
      }

      if (delta.type === 'done') {
        // OpenAI Chat 客户端期望字面量 "data: [DONE]"，不是一段 JSON body；
        // Responses/Messages 客户端则通过各自的 encode 得到收尾事件（如 message_stop）。
        if (clientKind === 'chat') {
          res.write(sseDone());
          doneSent = true;
        } else {
          const encoded = encode(delta, ctx);
          if (encoded) writeEncoded(res, encoded);
        }
        break;
      }

      const encoded = encode(delta, ctx);
      if (encoded == null) continue;
      writeEncoded(res, encoded);
    }
    // 只有原生 OpenAI Chat 协议才有 [DONE] 这个哨兵事件；上游是
    // openai-responses 或 anthropic-messages 时，流结束的信号是 'finish'
    // 之后连接自然关闭，从来不会产生 canonical 的 'done' delta。这里必须
    // 补发一次 [DONE]，否则 chat 客户端会一直等这个终止标记等到超时，
    // 表现为“Stream ended without finish_reason”——即使网关已经正确写出
    // 了带 finish_reason 的最后一个 chunk。
    if (clientKind === 'chat' && !doneSent) {
      res.write(sseDone());
    }
    health.recordSuccess(providerId, model);
    logs.add({
      trace_id: traceId, client_kind: clientKind, model, provider_id: providerId,
      attempts, final_status: 200, duration_ms: Date.now() - startedAt,
      stream: true, text_length: textLength, cost,
      ...usageLogFields(ctx._finalUsage),
    });
  } catch (err) {
    health.recordFailure(providerId, model, 'stream_interrupted');
    logs.add({
      trace_id: traceId, client_kind: clientKind, model, provider_id: providerId,
      attempts, final_status: 599, duration_ms: Date.now() - startedAt,
      stream: true, error: 'stream_interrupted', text_length: textLength, cost,
      ...usageLogFields(ctx._finalUsage),
    });
  } finally {
    if (!res.writableEnded) res.end();
  }
}

function writeEncoded(res, encoded) {
  if (typeof encoded === 'string') {
    res.write(sseFrame(encoded));
  } else {
    res.write(`event: ${encoded.event}\n`);
    res.write(sseFrame(encoded.data));
  }
}
