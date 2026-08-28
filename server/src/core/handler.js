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

  // 客户端断开时取消上游请求。不这么做的话客户端 Ctrl-C 之后上游会继续生成
  // 完整回复并全额计费，而 res.write 在已结束的响应上是静默 no-op，网关还会
  // 把这次请求记成 200 成功、刷新 provider 健康度 —— 钱和观测数据同时失真。
  //
  // 必须监听 res 而不是 req：req 的 'close' 表示"请求体接收完毕"，在正常请求
  // 里也会立刻触发（实测 +2ms），拿它当断开信号会把每一个请求都误判成客户端
  // 已走。res 的 'close' 才是连接关闭，用 writableEnded 区分正常收尾和中途断开。
  const clientGone = new AbortController();
  const onResClose = () => {
    if (!res.writableEnded) clientGone.abort();
  };
  res.once('close', onResClose);

  try {
    for (let i = 0; i < candidates.length; i++) {
      const provider = candidates[i];
      const isLast = i === candidates.length - 1;
      const attemptStart = Date.now();

      if (clientGone.signal.aborted) return; // 客户端已走，没必要再试下一个

      let result;
      try {
        // 请求编码放进 try：provider.type 非法时 REQUEST_ENCODERS[type] 是
        // undefined，同步抛错会逃出 async 路由变成 unhandledRejection
        const encode = REQUEST_ENCODERS[provider.type];
        if (!encode) throw new Error(`未知 provider type: ${provider.type}`);
        const upstreamBody = encode(canonical);
        result = await callProvider(provider, upstreamBody, { signal: clientGone.signal });
      } catch (err) {
        if (clientGone.signal.aborted) return; // 是客户端主动断开，不是上游故障
        result = { ok: false, network: true, errorInfo: { kind: 'unexpected', retriable: true }, error: err };
      }

      if (!result.ok) {
        // 客户端主动断开：不是上游故障，不记健康度、不转移、不写响应
        if (result.aborted || clientGone.signal.aborted) return;
        health.recordFailure(provider.id, model, result.errorInfo?.kind || 'unknown');
        attempts.push({
          provider_id: provider.id,
          status: result.status ?? null,
          kind: result.errorInfo?.kind,
          duration_ms: Date.now() - attemptStart,
        });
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

      // 成功建立上游连接。上游是否流式只看它自己的 content-type，和客户端请求的
      // stream 完全可能不一致 —— 中转站不遵守 stream 参数是常见现象。两种错配
      // 都必须由网关转换掉，否则客户端 SDK 直接崩：
      //   客户端要流式、上游回 JSON  -> SDK 的 stream=True 解析器拿到裸 JSON 报错
      //   客户端要非流式、上游回 SSE -> 客户端拿到没法 JSON.parse 的 SSE 文本
      const wantStream = !!canonical.stream;

      if (result.isStream && !wantStream) {
        // 上游多给了流：读完聚合成一个完整响应再按非流式返回
        const c = await aggregateStreamToCanonical({
          providerType: provider.type, upstreamRes: result.res, clientGone,
        }).catch(() => null);
        result.abort?.();
        if (!c) {
          health.recordFailure(provider.id, model, 'stream_aggregate_failed');
          attempts.push({ provider_id: provider.id, status: result.status, kind: 'stream_aggregate_failed' });
          continue;
        }
        if (clientGone.signal.aborted) return;
        health.recordSuccess(provider.id, model);
        logs.add({
          trace_id: traceId, client_kind: clientKind, model, provider_id: provider.id,
          attempts, final_status: 200, duration_ms: Date.now() - startedAt,
          stream_mismatch: 'upstream_stream_client_json',
          ...usageLogFields(c.usage),
          body_summary: summarizeBody({ content: c.content?.slice?.(0, 200) }),
        });
        res.status(200).json(encodeClientResponse(clientKind, c));
        return;
      }

      if (result.isStream) {
        await forwardStream({
          app, clientKind, providerType: provider.type, providerId: provider.id, model,
          upstreamRes: result.res, req, res, traceId, attempts, startedAt,
          clientGone, upstreamAbort: result.abort,
        });
        return;
      }

      const json = await result.res.json().catch(() => null);
      result.cleanup?.();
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

      if (wantStream) {
        // 上游少给了流：把完整响应拆成合法的流式事件发给客户端
        writeSyntheticStream({ clientKind, model, canonicalResponse: c, res });
        logs.add({
          trace_id: traceId, client_kind: clientKind, model, provider_id: provider.id,
          attempts, final_status: 200, duration_ms: Date.now() - startedAt, cost,
          stream: true, stream_mismatch: 'upstream_json_client_stream',
          text_length: (c.content || '').length,
          ...usageLogFields(c.usage),
        });
        return;
      }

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

    // 循环自然结束（每个候选都因 invalid_json 之类的原因 continue 掉了）。
    // 早期实现在这里直接返回，res 从未被写入，Express 也不会兜底 —— 连接
    // 一直吊到客户端自己超时，且请求日志里连一条记录都没有，面板上完全
    // 看不到这次请求。必须显式收尾。
    if (res.headersSent) return;
    logs.add({
      trace_id: traceId,
      client_kind: clientKind,
      model,
      attempts,
      final_status: 502,
      duration_ms: Date.now() - startedAt,
      error: 'all_candidates_exhausted',
    });
    res.status(502).json({
      error: {
        type: 'all_candidates_exhausted',
        message: `模型 "${model}" 的所有 provider 都没有返回可用响应（常见原因：上游返回了非 JSON 内容，如站点防护页）`,
        attempts,
      },
    });
  } finally {
    res.removeListener('close', onResClose);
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

// 流式转发。一旦响应头发出就无法再切 provider（HTTP 固有限制），所以这里的
// 目标不是故障转移，而是"任何结束方式都给客户端一个协议合法的收尾"。
//
// IDLE_TIMEOUT_MS 是相邻 chunk 之间的最大间隔：callProvider 的总超时在响应头
// 到达时就失效了，body 读取阶段必须靠这个兜住"上游发一帧后永久静默"。
const IDLE_TIMEOUT_MS = 120000;

async function forwardStream({
  app, clientKind, providerType, providerId, model, upstreamRes, req, res,
  traceId, attempts, startedAt, clientGone, upstreamAbort,
}) {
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
  let finishSent = false;   // 是否已写出带 finish_reason 的收尾帧
  let cost = null;
  let upstreamError = null; // 上游在流中途明确报告的错误
  let idleTimer = null;

  const armIdleTimer = () => {
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      upstreamError = 'idle_timeout';
      upstreamAbort?.();
    }, IDLE_TIMEOUT_MS);
  };

  try {
    armIdleTimer();
    for await (const dataStr of iterateSSE(upstreamRes.body)) {
      armIdleTimer();
      // 客户端已经走了：立刻停止读上游并取消它，否则上游会把整轮生成完并计费
      if (clientGone?.signal.aborted || res.writableEnded || res.destroyed) {
        upstreamAbort?.();
        break;
      }

      const delta = parse(dataStr);
      if (!delta) continue;

      // 上游明确报错（Anthropic 的 {"type":"error"}、Responses 的 response.failed
      // 等）。早期实现把这些归到 noop 直接跳过，然后按成功收尾——客户端拿到一个
      // 语法完整但内容被截断的 200 流，失败的 provider 健康度还被刷成成功。
      const errKind = detectStreamError(delta, providerType);
      if (errKind) {
        upstreamError = errKind;
        break;
      }

      if (delta.type === 'noop') continue;
      textLength += delta.text?.length || 0;

      // finish delta 带 usage（含 cost），非流式路径在上游 JSON 里拿，流式在这里拿
      if (delta.type === 'finish' && delta.usage?.cost != null) {
        cost = delta.usage.cost;
      }

      // 只报告 usage 的事件（Anthropic message_start 的输入侧 + 缓存明细，
      // OpenAI finish 之后补发的 usage 帧）：暂存合并，不产生客户端事件。
      if (delta.type === 'usage') {
        stashUsage(delta, ctx);
        continue;
      }

      if (delta.type === 'done') {
        // OpenAI Chat 客户端期望字面量 "data: [DONE]"，不是一段 JSON body；
        // Responses/Messages 客户端则通过各自的 encode 得到收尾事件（如 message_stop）。
        if (clientKind === 'chat') {
          res.write(sseDone());
        } else {
          const encoded = encode(delta, ctx);
          if (encoded) writeEncoded(res, encoded);
        }
        doneSent = true; // 非 chat 分支也要标记，否则 finalizeStream 会重复发一遍收尾
        break;
      }

      const encoded = encode(delta, ctx);
      if (encoded == null) continue;
      if (delta.type === 'finish') finishSent = true;
      writeEncoded(res, encoded);
    }
    clearTimeout(idleTimer);

    // 客户端断开：既不算成功也不算失败，provider 健康度不能动（上游可能好得很），
    // 日志单独记一种状态，避免把用户没收到的回复算成 200 成功请求。
    if (clientGone?.signal.aborted || res.destroyed) {
      logs.add({
        trace_id: traceId, client_kind: clientKind, model, provider_id: providerId,
        attempts, final_status: 499, duration_ms: Date.now() - startedAt,
        stream: true, error: 'client_aborted', text_length: textLength, cost,
        ...usageLogFields(ctx._finalUsage),
      });
      return;
    }

    if (upstreamError) {
      // 头已经发出去了，没法改状态码，但至少给客户端一个合法的收尾，
      // 否则 OpenAI SDK 会报 "Stream ended without finish_reason" 或干等超时
      finalizeStream(res, clientKind, ctx, encode, { finishSent, doneSent, reason: 'error' });
      health.recordFailure(providerId, model, upstreamError);
      logs.add({
        trace_id: traceId, client_kind: clientKind, model, provider_id: providerId,
        attempts, final_status: 599, duration_ms: Date.now() - startedAt,
        stream: true, error: upstreamError, text_length: textLength, cost,
        ...usageLogFields(ctx._finalUsage),
      });
      return;
    }

    // 只有原生 OpenAI Chat 协议才有 [DONE] 这个哨兵事件；上游是
    // openai-responses 或 anthropic-messages 时，流结束的信号是 'finish'
    // 之后连接自然关闭，从来不会产生 canonical 的 'done' delta。这里必须
    // 补发一次 [DONE]，否则 chat 客户端会一直等这个终止标记等到超时，
    // 表现为"Stream ended without finish_reason"——即使网关已经正确写出
    // 了带 finish_reason 的最后一个 chunk。
    finalizeStream(res, clientKind, ctx, encode, { finishSent, doneSent, reason: 'ok' });
    health.recordSuccess(providerId, model);
    logs.add({
      trace_id: traceId, client_kind: clientKind, model, provider_id: providerId,
      attempts, final_status: 200, duration_ms: Date.now() - startedAt,
      stream: true, text_length: textLength, cost,
      ...usageLogFields(ctx._finalUsage),
    });
  } catch (err) {
    clearTimeout(idleTimer);
    // 客户端断开导致的读流失败同样不该记成上游故障
    if (clientGone?.signal.aborted || res.destroyed) {
      logs.add({
        trace_id: traceId, client_kind: clientKind, model, provider_id: providerId,
        attempts, final_status: 499, duration_ms: Date.now() - startedAt,
        stream: true, error: 'client_aborted', text_length: textLength, cost,
        ...usageLogFields(ctx._finalUsage),
      });
      return;
    }
    finalizeStream(res, clientKind, ctx, encode, { finishSent, doneSent, reason: 'error' });
    health.recordFailure(providerId, model, 'stream_interrupted');
    logs.add({
      trace_id: traceId, client_kind: clientKind, model, provider_id: providerId,
      attempts, final_status: 599, duration_ms: Date.now() - startedAt,
      stream: true, error: 'stream_interrupted', text_length: textLength, cost,
      ...usageLogFields(ctx._finalUsage),
    });
  } finally {
    clearTimeout(idleTimer);
    upstreamAbort?.();
    if (!res.writableEnded) res.end();
  }
}

// 三个协议里"上游明确报告本轮生成失败"的事件形状。这些以前都落进 parse 的
// default 分支变成 noop 被静默丢弃。
function detectStreamError(delta, providerType) {
  const raw = delta.raw;
  if (!raw || typeof raw !== 'object') return null;
  if (raw.type === 'error') return raw.error?.type || 'upstream_stream_error';
  if (raw.type === 'response.failed') return 'upstream_response_failed';
  if (raw.type === 'response.incomplete') return 'upstream_response_incomplete';
  // OpenAI Chat 的错误帧：没有 choices，只有一个 error 对象
  if (raw.error && !raw.choices) return raw.error?.type || 'upstream_stream_error';
  return null;
}

// 给客户端一个协议合法的流收尾。正常结束和异常中断都要走这里，客户端 SDK
// 才不会卡在"等 finish_reason / 等 [DONE]"上。
function finalizeStream(res, clientKind, ctx, encode, { finishSent, doneSent, reason }) {
  if (res.writableEnded) return;
  if (clientKind === 'chat') {
    if (!finishSent && reason === 'error') {
      // 异常中断时补一个带 finish_reason 的 chunk，语义上标成 length
      // （内容不完整），比让客户端拿到一个没有 finish_reason 的流强
      const encoded = encode({ type: 'finish', finish_reason: 'length' }, ctx);
      if (encoded) writeEncoded(res, encoded);
    }
    if (!doneSent) res.write(sseDone());
    return;
  }
  if (!finishSent && reason === 'error') {
    const encoded = encode({ type: 'finish', finish_reason: 'max_tokens' }, ctx);
    if (encoded) writeEncoded(res, encoded);
  }
  if (!doneSent) {
    const encoded = encode({ type: 'done' }, ctx);
    if (encoded) writeEncoded(res, encoded);
  }
}

function writeEncoded(res, encoded) {
  // encoder 可能返回单个事件，也可能返回一组（Anthropic 目标下一个 canonical
  // delta 常要展开成 message_start + content_block_start + delta 多个事件）
  if (Array.isArray(encoded)) {
    for (const e of encoded) writeEncoded(res, e);
    return;
  }
  if (typeof encoded === 'string') {
    res.write(sseFrame(encoded));
  } else {
    res.write(`event: ${encoded.event}\n`);
    res.write(sseFrame(encoded.data));
  }
}

// ---- stream 参数错配的两种补偿 ----

// 上游回了 SSE 但客户端要非流式：把整条流读完，拼成一份 canonical 响应。
// 复用流式 parser，所以三种上游协议都能走这条路。
async function aggregateStreamToCanonical({ providerType, upstreamRes, clientGone }) {
  const parse = CHUNK_PARSERS[providerType];
  const ctx = newStreamContext(null);
  let content = '';
  let finishReason = null;
  let id = null;
  let model = null;
  const toolCalls = new Map(); // index -> { id, name, arguments }

  for await (const dataStr of iterateSSE(upstreamRes.body)) {
    if (clientGone?.signal.aborted) break;
    const delta = parse(dataStr);
    if (!delta) continue;
    if (delta.id && !id) id = delta.id;
    if (delta.model && !model) model = delta.model;

    if (delta.type === 'usage') { stashUsage(delta, ctx); continue; }
    if (delta.type === 'text') { content += delta.text || ''; continue; }
    if (delta.type === 'tool_call_delta') {
      const cur = toolCalls.get(delta.index) || { id: null, name: null, arguments: '' };
      if (delta.id) cur.id = delta.id;
      if (delta.name != null) cur.name = delta.name;
      cur.arguments += delta.arguments_delta || '';
      toolCalls.set(delta.index, cur);
      continue;
    }
    if (delta.type === 'finish') {
      finishReason = delta.finish_reason ?? finishReason;
      if (delta.usage) stashUsage(delta, ctx);
      continue;
    }
    if (delta.type === 'done') break;
  }

  const tc = [...toolCalls.values()]
    .filter((x) => x.name)
    .map((x) => ({ id: x.id, name: x.name, arguments: x.arguments || '{}' }));
  return {
    id, model, content,
    tool_calls: tc.length > 0 ? tc : null,
    finish_reason: finishReason,
    usage: ctx._finalUsage || ctx._pendingUsage || null,
    raw: null,
  };
}

// 上游回了完整 JSON 但客户端要流式：把它拆成合法的流式事件序列。
// 内容整块作为一个 text delta 发出（不切碎，没必要假装逐 token 生成），
// 然后走正常的 finish + 收尾路径，保证客户端 SDK 能正确解析和终止。
function writeSyntheticStream({ clientKind, model, canonicalResponse: c, res }) {
  res.status(200);
  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders?.();

  const ctx = newStreamContext(c.model || model);
  const encode = CLIENT_ENCODERS[clientKind];

  if (c.content) {
    const encoded = encode({ type: 'text', text: c.content }, ctx);
    if (encoded) writeEncoded(res, encoded);
  }
  // 工具调用：先开块（带 id/name），再补完整参数，再收块
  for (const [i, tcItem] of (c.tool_calls || []).entries()) {
    const open = encode({ type: 'tool_call_delta', index: i, id: tcItem.id, name: tcItem.name, arguments_delta: '' }, ctx);
    if (open) writeEncoded(res, open);
    const args = encode({ type: 'tool_call_delta', index: i, arguments_delta: tcItem.arguments || '{}' }, ctx);
    if (args) writeEncoded(res, args);
    const close = encode({ type: 'tool_call_stop', index: i }, ctx);
    if (close) writeEncoded(res, close);
  }

  const finishDelta = {
    type: 'finish',
    finish_reason: c.tool_calls ? 'tool_calls' : (c.finish_reason || 'stop'),
    usage: c.usage ? usageToUpstreamShape(c.usage) : null,
    usage_from: 'openai',
  };
  const fin = encode(finishDelta, ctx);
  if (fin) writeEncoded(res, fin);

  if (clientKind === 'chat') {
    res.write(sseDone());
  } else {
    const done = encode({ type: 'done' }, ctx);
    if (done) writeEncoded(res, done);
  }
  res.end();
}

// canonical usage 回退成 OpenAI 形状，好让流式 encoder 走它统一的换算路径
function usageToUpstreamShape(u) {
  const out = { prompt_tokens: u.input || 0, completion_tokens: u.output || 0, total_tokens: u.total || 0 };
  if (u.cache_read) out.prompt_tokens_details = { cached_tokens: u.cache_read };
  return out;
}
