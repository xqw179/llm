import crypto from 'node:crypto';
import { pickCandidates, configuredRouteCount, routeUpstream, upstreamSuffix } from './router.js';
import { reasoningEffortFor } from '../config/loader.js';
import { callProvider } from '../upstreams/request.js';
import { iterateSSE, sseFrame, sseDone } from './sse.js';
import { classifyAgent } from './usageLedger.js';
import { ConcurrencyLimiter, concurrencyLimits } from './concurrency.js';
import { summarizeBudget, budgetBlockError } from './budget.js';
import {
  canonicalToChatRequest, canonicalToResponsesRequest, canonicalToMessagesRequest,
  chatResponseToCanonical, responsesResponseToCanonical, messagesResponseToCanonical,
  canonicalToChatResponse, canonicalToResponsesResponse, canonicalToMessagesResponse,
  usageToOpenAIShape, ensureToolName,
} from '../adapters/normalize.js';
import { redactOutbound } from '../security/redact.js';
import {
  parseChatChunk, parseMessagesEvent, parseResponsesEvent,
  encodeAsChatChunk, encodeAsMessagesEvent, encodeAsResponsesEvent,
  newStreamContext, stashUsage, mergeToolArguments,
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
// providerId 仅供管理面板的定向测试使用；正常请求不传，仍按路由优先级故障转移。
// pinUpstream 配合 providerId 指定该站点下的哪个上游模型：同一站点挂了多个模型时，
// 只靠 providerId 分不清条目。
export async function handleCanonicalRequest({ app, clientKind, canonical, req, res, providerId, pinUpstream = null }) {
  const { cfg, health, logs, ledger } = app;
  const model = canonical.model;
  // 下游客户端类型：从 User-Agent 猜（codex / zcode / browser / curl …），
  // 进请求日志的 client_agent 字段和用量总账的 agent 维度。
  const clientAgent = classifyAgent(req?.headers?.['user-agent']);
  // 成本护栏：放在挑候选之前，超预算的请求一次上游调用都不会发生。
  // 定向测试（providerId 存在）故意放行——预算打满之后还要能用控制台验证
  // 配置是不是好的，否则只能去手改配置文件才能自证，体验太差。
  // 默认配置里没有 budget（或全 0），这里零成本短路。
  const budgetCfg = cfg.gateway?.budget;
  if (!providerId && budgetCfg
    && (Number(budgetCfg.daily_usd) > 0 || Number(budgetCfg.monthly_usd) > 0)) {
    const budgetState = summarizeBudget(ledger?.days?.values?.() ?? [], budgetCfg);
    const blockErr = budgetBlockError(budgetState, model);
    if (blockErr) {
      // 只按「日 + 口径」告警一次，否则超限后每个请求刷一行控制台
      const warnKey = `${budgetState.today}:${budgetState.reason}`;
      if (app._budgetWarnKey !== warnKey) {
        app._budgetWarnKey = warnKey;
        const scope = blockErr.scope === 'monthly' ? '本月' : '今日';
        console.warn(`[budget] ${scope}成本 $${blockErr.spent_usd.toFixed(4)} 已达预算 $${blockErr.limit_usd}，请求被拒绝`);
      }
      res.status(402).json({ error: blockErr });
      return;
    }
  }

  let candidates;
  if (providerId) {
    // 定向测试：面板已校验 provider 属于该路由，这里从同一条路由里取出
    // upstream_model（route 条目被并发改掉时取不到，回退网关 ID）。
    const provider = cfg.providers.find((p) => p.id === providerId);
    if (!provider) {
      res.status(404).json({
        error: { type: 'no_provider', message: `没有为模型 "${model}" 配置任何 provider（检查 config/providers.json 的 routes）` },
      });
      return;
    }
    const route = Object.hasOwn(cfg.routes, model)
      ? (cfg.routes[model] || []).find((r) => r.provider_id === providerId
        && (pinUpstream == null || routeUpstream(model, r) === pinUpstream))
      : null;
    candidates = [{ provider, route, upstreamModel: route?.upstream_model || model }];
  } else {
    candidates = pickCandidates(cfg, health, model);
  }

  if (candidates.length === 0) {
    // 配了路由却选不出候选，只可能是所有 provider 都被鉴权熔断了。报 404
    // 「没有配置 provider」会把用户引向配置排查，而真正要做的是换 key。
    const configured = configuredRouteCount(cfg, model);
    if (configured > 0) {
      const blocked = (cfg.routes[model] || [])
        .map((r) => r?.provider_id)
        .filter((id) => id && health.isProviderBlocked?.(id))
        .map((id) => ({ provider_id: id, quarantine_until: health.providerQuarantineUntil?.(id) ?? null }));
      res.status(503).json({
        error: {
          type: 'provider_auth_blocked',
          message: `模型 "${model}" 的 ${configured} 条路由均因 provider 鉴权失效被熔断，请更新凭据或用 /api/health/reset 复位`,
          blocked,
        },
      });
      return;
    }
    res.status(404).json({
      error: { type: 'no_provider', message: `没有为模型 "${model}" 配置任何 provider（检查 config/providers.json 的 routes）` },
    });
    return;
  }

  const traceId = crypto.randomUUID();
  const attempts = [];
  let selectedCandidate = null;
  // 出站脱敏的累计命中。只记「类型 + 次数」，绝不记命中的原文 —— 这份数据
  // 会进内存日志环、JSONL 和 /api/logs，把原文记进来等于换个地方重新泄漏。
  const redactHits = [];
  // 日志里统一用它。没有命中时返回空对象，交给展开语法自然消失，避免
  // 每条正常请求都多两个 null 字段。
  const redactLogFields = () => {
    if (redactHits.length === 0) return {};
    const kinds = {};
    let hits = 0;
    for (const entry of redactHits) {
      hits += entry.hits;
      for (const [kind, count] of Object.entries(entry.kinds || {})) kinds[kind] = (kinds[kind] || 0) + count;
    }
    return {
      redacted: true,
      redacted_hits: hits,
      redacted_kinds: kinds,
      redacted_providers: [...new Set(redactHits.map((e) => e.provider_id))],
    };
  };
  const routingLogFields = () => {
    const reason = selectedCandidate?.selection_reason
      || candidates[0]?.selection_reason
      || 'priority 模式：按配置 priority 顺序';
    return { routing_reason: reason, selection_reason: reason };
  };
  let concurrencySkipped = false;
  const startedAt = Date.now();
  // body 读取阶段的空闲超时(见 readJsonWithIdleTimeout / aggregateStreamToCanonical)
  const bodyIdleMs = Number(app.cfg.gateway.body_idle_ms) || IDLE_TIMEOUT_MS;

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
      const { provider, route, upstreamModel } = candidates[i];
      // 健康度按「站点 × 上游模型」记：同站点的另一个条目不跟着一起冷却
      const hUp = upstreamSuffix(model, upstreamModel);
      const isLast = i === candidates.length - 1;
      const attemptStart = Date.now();

      if (clientGone.signal.aborted) return; // 客户端已走，没必要再试下一个

      // 租户级熔断：上一个候选连续失败达到阈值就切断转移，不再烧下一个 provider。
      // 这阻止 codex-local 之类的渠道在 TLS 抖动时把故障传染到 merge/pie（token 翻倍计）。
      // 阈值不含 0：允许未达阈值时继续尝试下一候选；达到配置阈值说明上游在持续烧，切断。
      if (i > 0 && !providerId) {
        const prev = candidates[i - 1];
        const prevStats = health.stats?.(prev.provider.id, model, upstreamSuffix(model, prev.upstreamModel));
        const consecutiveFailures = Number(prevStats?.consecutive_failures ?? 0);
        const threshold = health.failureThreshold;
        const sameProviderDifferentUpstream = prev.provider.id === provider.id && prev.upstreamModel !== upstreamModel;
        if (!sameProviderDifferentUpstream && consecutiveFailures >= threshold) {
          break; // 保持跨 provider 的阈值截断；同 provider 的不同上游仍可作为独立 fallback
        }
      }

      // Optional non-blocking limits. Lazily attach the limiter so existing app
      // construction remains compatible and uncapped routes incur no queue.
      // routeKey 带上上游模型：同一站点的两个条目各有自己的路由级并发上限。
      const limiter = app.concurrencyLimiter || (app.concurrencyLimiter = new ConcurrencyLimiter());
      const lease = limiter.acquire({
        providerId: provider.id,
          routeKey: `${model}::${provider.id}${hUp ? `::${hUp}` : ''}`,
        ...concurrencyLimits(provider, route),
      });
      if (!lease) {
        concurrencySkipped = true;
        attempts.push({ provider_id: provider.id, status: null, kind: 'concurrency_limit' });
        continue;
      }
      selectedCandidate = candidates[i];
      // 记录真正取得并发租约、实际准备请求的候选。放在 router 排序阶段会把
      // 因并发上限被跳过的第一名误记为已选中，长期扭曲 adaptive 公平性分数。
      if (cfg.gateway?.routing_strategy === 'adaptive') {
        health.recordSelection?.(provider.id, model, attemptStart, hUp);
      }
      let released = false;
      const release = () => {
        if (released) return;
        released = true;
        res.off('close', release);
        res.off('finish', release);
        lease.release();
      };
      // 最后的保险：未来新增的 decoder/encoder 若在显式 release 之前抛错，
      // Express 的错误响应完成或连接关闭时也会归还租约，避免并发槽永久泄漏。
      res.once('close', release);
      res.once('finish', release);

      let result;
      try {
        // 请求编码放进 try：provider.type 非法时 REQUEST_ENCODERS[type] 是
        // undefined，同步抛错会逃出 async 路由变成 unhandledRejection。
        // 编码必须在每个候选内部做：同一个网关模型的不同路由可能配了不同的
        // upstream_model，故障转移时第二个候选要带着自己的上游模型名发请求。
        const encode = REQUEST_ENCODERS[provider.type];
        if (!encode) throw new Error(`未知 provider type: ${provider.type}`);
        // Anthropic Messages 的 canonicalToMessagesRequest 接受第二个可选参数，
        // 用来覆盖网关/路由默认的 max_tokens 兜底。其它协议 encoder 忽略它。
        const encodeOpts = {
          defaultMaxTokens: route?.default_max_tokens ?? cfg.gateway?.default_max_tokens ?? 8192,
          reasoningEffort: reasoningEffortFor(cfg, model),
        };
        const upstreamBody = encode(upstreamModel === model ? canonical : { ...canonical, model: upstreamModel }, encodeOpts);
        // 出站秘钥脱敏：这是**唯一**能拦住"明文 key 被发去中转站"的位置。
        // 放在 encode 之后而不是 canonical 上，是因为编码会把 system / messages /
        // tools 重新拼成目标协议的形状，只有最终要发出去的 body 才是真正会
        // 出网的字节。每个候选内部各脱一次：开了脱敏的候选拿到占位符，没开的
        // 候选仍然拿到原文（redactOutbound 返回的是新对象，不污染 canonical）。
        const guarded = redactOutbound(upstreamBody, { provider, gateway: cfg.gateway });
        if (guarded.stats?.hits) {
          redactHits.push({ provider_id: provider.id, ...guarded.stats });
        }
        result = await callProvider(provider, guarded.body, { signal: clientGone.signal });
      } catch (err) {
        if (clientGone.signal.aborted) { release(); return; } // 是客户端主动断开，不是上游故障
        result = { ok: false, network: true, errorInfo: { kind: 'unexpected', retriable: true }, error: err };
      }

      if (!result.ok) {
        // 客户端主动断开：不是上游故障，不记健康度、不转移、不写响应
        if (result.aborted || clientGone.signal.aborted) { release(); return; }
        // 客户端自己造成的错误（上游 400：请求字段非法等）同样不计入健康度：
        // 记了会把一个健康的 provider 推进指数冷却，把同模型的正常流量挤去
        // 故障转移。错误本身仍照常返回给客户端。
        if (!result.errorInfo?.clientCaused) {
          health.recordFailure(provider.id, model, result.errorInfo?.kind || 'unknown', { duration_ms: Date.now() - attemptStart }, route?.cooldown_disabled === true, hUp);
        }
        attempts.push({
          provider_id: provider.id,
          status: result.status ?? null,
          kind: result.errorInfo?.kind,
          duration_ms: Date.now() - attemptStart,
        });
        if (isLast || !result.errorInfo?.retriable) {
          release();
          logs.add({ ...routingLogFields(),
            trace_id: traceId,
            client_kind: clientKind, client_agent: clientAgent,
            model,
            attempts,
            final_status: result.status ?? 502,
            duration_ms: Date.now() - startedAt,
            error: result.errorInfo?.kind,
            // 上游错误正文不具备可信结构，可能逐字回显任意格式的凭据。
            // 固定省略比猜测 key 形状更安全，状态/分类/attempts 已足够诊断。
            body_summary: result.bodyText ? '[redacted] upstream error body omitted' : null,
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
        release();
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
        let aggregateError = null;
        const c = await aggregateStreamToCanonical({
          providerType: provider.type, upstreamRes: result.res, clientGone,
          idleMs: bodyIdleMs, upstreamAbort: result.abort,
        }).catch((err) => {
          aggregateError = err;
          return null;
        });
        result.abort?.();
        if (clientGone.signal.aborted) { release(); return; }
        if (!c) {
          const kind = typeof aggregateError?.code === 'string'
            ? aggregateError.code
            : 'stream_aggregate_failed';
          health.recordFailure(provider.id, model, kind, { duration_ms: Date.now() - attemptStart }, route?.cooldown_disabled === true, hUp);
          attempts.push({ provider_id: provider.id, status: result.status, kind });
          release();
          continue;
        }
        health.recordSuccess(provider.id, model, {
          duration_ms: Date.now() - attemptStart, cost: c.cost,
        }, hUp);
        c.model = model; // 回显网关 ID，与非流式路径一致
        ledger?.record(model, provider.id, clientAgent, c.usage, { cost: c.cost });
        logs.add({ ...routingLogFields(),
          trace_id: traceId, client_kind: clientKind, client_agent: clientAgent, model, provider_id: provider.id,
          upstream_model: upstreamModel,
          attempts, final_status: 200, duration_ms: Date.now() - startedAt,
          stream_mismatch: 'upstream_stream_client_json',
          ...redactLogFields(),
          cost: c.cost,
          ...usageLogFields(c.usage),
          ...finishReasonLogFields(c.finish_reason),
          text_length: (c.content || '').length,
        });
        release();
        res.status(200).json(encodeClientResponse(clientKind, c));
        return;
      }

      if (result.isStream) {
        await forwardStream({
          app, clientKind, providerType: provider.type, providerId: provider.id, model, upstreamModel,
          routingReason: selectedCandidate?.selection_reason || candidates[0]?.selection_reason,
          upstreamRes: result.res, req, res, traceId, attempts, startedAt,
          clientGone, upstreamAbort: result.abort, idleMs: bodyIdleMs, clientAgent,
          onRelease: release, cooldownDisabled: route?.cooldown_disabled === true,
          // 流式路径有自己的三处 logs.add，脱敏命中通过参数带过去。
          redactLogFields: redactLogFields(),
        });
        return;
      }

      // 非流式 body 读取同样要有空闲超时:res.json() 不可超时,上游发完响应头
      // 后装死时请求会吊到 undici 默认的 5 分钟 bodyTimeout,再按候选数串行放大。
      let bodyIdleTimedOut = false;
      let jsonError = null;
      let json;
      try {
        json = await readJsonWithIdleTimeout(result.res, bodyIdleMs, () => {
          bodyIdleTimedOut = true;
          result.abort?.();
        });
      } catch (err) {
        if (clientGone.signal.aborted) { release(); return; } // 客户端断开导致的读失败,不是上游故障
        json = null;
        jsonError = err;
      }
      result.cleanup?.();
      if (!json) {
        const kind = jsonError?.code === 'BODY_TOO_LARGE' ? 'body_too_large'
          : bodyIdleTimedOut ? 'body_idle_timeout' : 'invalid_json';
        health.recordFailure(provider.id, model, kind, { duration_ms: Date.now() - attemptStart }, route?.cooldown_disabled === true, hUp);
        attempts.push({ provider_id: provider.id, status: result.status, kind });
        release();
        continue;
      }
      const cost = typeof json?.usage?.cost === 'number' ? json.usage.cost : null;
      health.recordSuccess(provider.id, model, { duration_ms: Date.now() - attemptStart, cost }, hUp);
      const c = RESPONSE_DECODERS[provider.type](json);
      // 上游响应里的 model 是它自己的真名（配了 upstream_model 时和客户端请求的
      // ID 不同），客户端只认识网关统一 ID，回显网关 ID 保持流式/非流式一致。
      c.model = model;
      // 上游响应里的 usage.cost 是该次调用的实际成本（USD），merge 等中转会返回。
      // 记进日志用于累计统计——不依赖 mgmt_ management key 就能算出花了多少。
      if (wantStream) {
        // 上游少给了流：把完整响应拆成合法的流式事件发给客户端
        writeSyntheticStream({ clientKind, model, canonicalResponse: c, res });
        ledger?.record(model, provider.id, clientAgent, c.usage, { cost });
        logs.add({ ...routingLogFields(),
          trace_id: traceId, client_kind: clientKind, client_agent: clientAgent, model, provider_id: provider.id,
          upstream_model: upstreamModel,
          attempts, final_status: 200, duration_ms: Date.now() - startedAt, cost,
          stream: true, stream_mismatch: 'upstream_json_client_stream',
          text_length: (c.content || '').length,
          ...redactLogFields(),
          ...usageLogFields(c.usage),
          ...finishReasonLogFields(c.finish_reason),
        });
        release();
        return;
      }

      ledger?.record(model, provider.id, clientAgent, c.usage, { cost });
      logs.add({ ...routingLogFields(),
        trace_id: traceId,
        client_kind: clientKind, client_agent: clientAgent,
        model,
        provider_id: provider.id,
        upstream_model: upstreamModel,
        attempts,
        final_status: 200,
        duration_ms: Date.now() - startedAt,
        cost,
        ...redactLogFields(),
        ...usageLogFields(c.usage),
        ...finishReasonLogFields(c.finish_reason),
        text_length: (c.content || '').length,
      });
      release();
      res.status(200).json(encodeClientResponse(clientKind, c));
      return;
    }

    // 循环自然结束（每个候选都因 invalid_json 之类的原因 continue 掉了）。
    // 早期实现在这里直接返回，res 从未被写入，Express 也不会兜底 —— 连接
    // 一直吊到客户端自己超时，且请求日志里连一条记录都没有，面板上完全
    // 看不到这次请求。必须显式收尾。
    if (res.headersSent) return;
    if (concurrencySkipped && attempts.length > 0 && attempts.every((a) => a.kind === 'concurrency_limit')) {
      logs.add({ ...routingLogFields(), trace_id: traceId, client_kind: clientKind, client_agent: clientAgent, model,
        attempts, final_status: 429, duration_ms: Date.now() - startedAt, error: 'concurrency_limit' });
      res.status(429).json({ error: { type: 'concurrency_limit', message: `模型 "${model}" 当前并发已达上限，请稍后重试`, attempts } });
      return;
    }
    logs.add({ ...routingLogFields(),
      trace_id: traceId,
      client_kind: clientKind, client_agent: clientAgent,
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

// 输出因 max_tokens 用尽被截断是"沉默的质量下降"事件——内容不完整但状态码
// 和成功一模一样，不单独标记的话在面板上根本分不出来。finish_reason 取
// canonical 值（各协议原始值已在 normalize/stream 里归一），同时给布尔
// truncated 方便前端聚合统计。
function finishReasonLogFields(finishReason) {
  if (!finishReason) return {};
  const out = { finish_reason: finishReason };
  // canonical 终结原因集合：stop/end_turn/complete('complete' 等一般已归一为 stop)、
  // length/max_tokens、tool_calls。后两类中 length/max_tokens 代表被输出上限截断。
  if (finishReason === 'length' || finishReason === 'max_tokens') out.truncated = true;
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
// 可被配置 gateway.body_idle_ms 覆盖(测试用小值),这是兜底默认值。
const IDLE_TIMEOUT_MS = 120000;

async function forwardStream({
  app, clientKind, providerType, providerId, model, upstreamModel, upstreamRes, req, res,
  traceId, attempts, startedAt, clientGone, upstreamAbort, idleMs, clientAgent, onRelease, routingReason,
  cooldownDisabled = false, redactLogFields = {},
}) {
  const { health, logs, ledger } = app;
  idleMs = Number(idleMs) || IDLE_TIMEOUT_MS;
  res.status(200);
  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders?.();

  // 客户端只认识网关统一 ID，流式上下文的 model 必须用它，不能被上游真名带偏
  const ctx = newStreamContext(model);

  const parse = CHUNK_PARSERS[providerType];
  const encode = CLIENT_ENCODERS[clientKind];
  let textLength = 0;
  let doneSent = false;
  let finishSent = false;   // 是否已写出带 finish_reason 的收尾帧
  let finishReason = null;  // 上游真正报告的收尾原因（截取则写日志标 truncated）
  let cost = null;
  let upstreamError = null; // 上游在流中途明确报告的错误
  let idleTimer = null;
  // 首帧到达时刻：含上游 prefill + 排队 + 连接建立。直接透出的观测，
  // 不能再从总时长/输出 token 里倒推——倒推把 prefill 摊进解码速率，
  // 会把"上下文过大"误判成"上游解码慢"。
  let firstChunkMs = null;

  const armIdleTimer = () => {
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      upstreamError = 'idle_timeout';
      upstreamAbort?.();
    }, idleMs);
  };

  try {
    armIdleTimer();
    for await (const dataStr of iterateSSE(upstreamRes.body)) {
      armIdleTimer();
      if (firstChunkMs === null) firstChunkMs = Date.now() - startedAt;
      // 客户端已经走了：立刻停止读上游并取消它，否则上游会把整轮生成完并计费
      if (clientGone?.signal.aborted || res.writableEnded || res.destroyed) {
        upstreamAbort?.();
        break;
      }

      const parsed = parse(dataStr);
      if (!parsed) continue;
      const deltas = Array.isArray(parsed) ? parsed : [parsed];
      let stopReading = false;
      for (const delta of deltas) {
        // 上游明确报错（Anthropic 的 {"type":"error"}、Responses 的 response.failed
        // 等）。早期实现把这些归到 noop 直接跳过，然后按成功收尾——客户端拿到一个
        // 语法完整但内容被截断的 200 流，失败的 provider 健康度还被刷成成功。
        const errKind = detectStreamError(delta, providerType);
        if (errKind) {
          upstreamError = errKind;
          stopReading = true;
          break;
        }

        if (delta.type === 'noop') continue;
        textLength += delta.text?.length || 0;

        // finish delta 带 usage（含 cost），非流式路径在上游 JSON 里拿，流式在这里拿
        if (delta.usage?.cost != null && Number.isFinite(Number(delta.usage.cost))) {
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
            writeChatUsageTail(res, ctx);
            res.write(sseDone());
          } else {
            const encoded = encode(delta, ctx);
            if (encoded) writeEncoded(res, encoded);
          }
          doneSent = true; // 非 chat 分支也要标记，否则 finalizeStream 会重复发一遍收尾
          stopReading = true;
          break;
        }

        const encoded = encode(delta, ctx);
        if (encoded == null) continue;
        if (delta.type === 'finish') {
          finishSent = true;
          finishReason = delta.finish_reason || finishReason;
        }
        writeEncoded(res, encoded);
      }
      if (stopReading) break;
    }
    clearTimeout(idleTimer);

    // 客户端断开：既不算成功也不算失败，provider 健康度不能动（上游可能好得很），
    // 日志单独记一种状态，避免把用户没收到的回复算成 200 成功请求。
    if (clientGone?.signal.aborted || res.destroyed) {
      logs.add({ routing_reason: routingReason || 'priority 模式：按配置 priority 顺序', selection_reason: routingReason || 'priority 模式：按配置 priority 顺序',
        trace_id: traceId, client_kind: clientKind, client_agent: clientAgent, model, provider_id: providerId,
        attempts, final_status: 499, duration_ms: Date.now() - startedAt,
        first_chunk_ms: firstChunkMs,
        stream: true, error: 'client_aborted', text_length: textLength, cost,
        ...usageLogFields(ctx._finalUsage),
      });
      return;
    }

    if (upstreamError) {
      // 头已经发出去了，没法改状态码，但至少给客户端一个合法的收尾，
      // 否则 OpenAI SDK 会报 "Stream ended without finish_reason" 或干等超时
      finalizeStream(res, clientKind, ctx, encode, { finishSent, doneSent, reason: 'error' });
      health.recordFailure(providerId, model, upstreamError, { duration_ms: Date.now() - startedAt }, cooldownDisabled, upstreamSuffix(model, upstreamModel));
      logs.add({ routing_reason: routingReason || 'priority 模式：按配置 priority 顺序', selection_reason: routingReason || 'priority 模式：按配置 priority 顺序',
        trace_id: traceId, client_kind: clientKind, client_agent: clientAgent, model, provider_id: providerId,
        attempts, final_status: 599, duration_ms: Date.now() - startedAt,
        first_chunk_ms: firstChunkMs,
        stream: true, error: upstreamError, text_length: textLength, cost,
        ...redactLogFields,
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
    health.recordSuccess(providerId, model, { duration_ms: Date.now() - startedAt, cost }, upstreamSuffix(model, upstreamModel));
    ledger?.record(model, providerId, clientAgent, ctx._finalUsage, { cost });
    logs.add({ routing_reason: routingReason || 'priority 模式：按配置 priority 顺序', selection_reason: routingReason || 'priority 模式：按配置 priority 顺序',
      trace_id: traceId, client_kind: clientKind, client_agent: clientAgent, model, provider_id: providerId,
      upstream_model: upstreamModel,
      attempts, final_status: 200, duration_ms: Date.now() - startedAt,
      first_chunk_ms: firstChunkMs,
      stream: true, text_length: textLength, cost,
      ...redactLogFields,
      ...usageLogFields(ctx._finalUsage),
      ...finishReasonLogFields(finishReason),
    });
  } catch (err) {
    clearTimeout(idleTimer);
    // 客户端断开导致的读流失败同样不该记成上游故障
    if (clientGone?.signal.aborted || res.destroyed) {
      logs.add({ routing_reason: routingReason || 'priority 模式：按配置 priority 顺序', selection_reason: routingReason || 'priority 模式：按配置 priority 顺序',
        trace_id: traceId, client_kind: clientKind, client_agent: clientAgent, model, provider_id: providerId,
        attempts, final_status: 499, duration_ms: Date.now() - startedAt,
        stream: true, error: 'client_aborted', text_length: textLength, cost,
        ...usageLogFields(ctx._finalUsage),
      });
      return;
    }
    finalizeStream(res, clientKind, ctx, encode, { finishSent, doneSent, reason: 'error' });
    // idle 超时通过 abort 触发,异常会落进这个 catch:用 upstreamError 区分
    // "空闲超时"和一般的中断,面板上才分得清"上游卡死"和"连接被掐断"。
    const kind = upstreamError || 'stream_interrupted';
    health.recordFailure(providerId, model, kind, { duration_ms: Date.now() - startedAt }, cooldownDisabled, upstreamSuffix(model, upstreamModel));
    logs.add({ routing_reason: routingReason || 'priority 模式：按配置 priority 顺序', selection_reason: routingReason || 'priority 模式：按配置 priority 顺序',
      trace_id: traceId, client_kind: clientKind, client_agent: clientAgent, model, provider_id: providerId,
      attempts, final_status: 599, duration_ms: Date.now() - startedAt,
      stream: true, error: kind, text_length: textLength, cost,
      ...redactLogFields,
      ...usageLogFields(ctx._finalUsage),
    });
  } finally {
    clearTimeout(idleTimer);
    upstreamAbort?.();
    onRelease?.();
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
    if (!doneSent) {
      writeChatUsageTail(res, ctx);
      res.write(sseDone());
    }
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

// chat 客户端的 usage 尾帧:OpenAI 在 include_usage 下的真实形态是 finish 帧
// 之后一个 choices 为空、只带 usage 的 chunk。usage 已经随 finish 帧发出过的
// (encodeAsChatChunk 会标记)不重发;只在"usage 晚于 finish 到达"时补——
// 不补的话,开 include_usage 的客户端在整个流里都拿不到 token 数。
function writeChatUsageTail(res, ctx) {
  if (ctx._chatUsageSent || !ctx._finalUsage) return;
  ctx._chatUsageSent = true;
  res.write(sseFrame(JSON.stringify({
    id: ctx.id,
    object: 'chat.completion.chunk',
    created: ctx.created,
    model: ctx.model,
    choices: [],
    usage: usageToOpenAIShape(ctx._finalUsage),
  })));
}

// ---- stream 参数错配的两种补偿 ----

// 带空闲超时的非流式 JSON body 读取。res.json() 没有任何应用层超时:上游发完
// 响应头后装死时,请求会一直吊到 undici 默认的 5 分钟 bodyTimeout。这里逐块
// 读 body,块间空闲超过 idleMs 就调用 abort() 掐掉上游,行为与流式路径的
// idle 超时一致。解析失败/中断都以异常抛出,由调用方按 invalid_json 等分支处理。
// TextDecoder 每次读取一个实例,绝不共享(教训见 sse.js 顶部的注释)。
// 体积上限与 sse.js 的 SSE 缓冲同口径:LLM 的非流式 JSON 远到不了这个量级,
// 超限只可能是坏上游/恶意中转在灌内存。
const MAX_JSON_BODY_BYTES = 8 * 1024 * 1024;

async function readJsonWithIdleTimeout(upstreamRes, idleMs, onIdle) {
  const reader = upstreamRes.body.getReader();
  const decoder = new TextDecoder('utf-8');
  let text = '';
  let total = 0;
  let timer = setTimeout(onIdle, idleMs);
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      clearTimeout(timer);
      total += value?.byteLength || 0;
      if (total > MAX_JSON_BODY_BYTES) {
        const err = new Error(`上游响应体超过 ${MAX_JSON_BODY_BYTES} 字节仍未结束，疑似异常`);
        err.code = 'BODY_TOO_LARGE';
        onIdle?.(); // 掐掉上游,别让它继续灌
        throw err;
      }
      text += decoder.decode(value, { stream: true });
      timer = setTimeout(onIdle, idleMs);
    }
    text += decoder.decode();
  } finally {
    clearTimeout(timer);
  }
  return JSON.parse(text);
}

// 上游回了 SSE 但客户端要非流式：把整条流读完，拼成一份 canonical 响应。
// 复用流式 parser，所以三种上游协议都能走这条路。
// 与 forwardStream 相同的空闲超时保护:聚合是"读 body"的另一种形态,
// 没有它的话上游发一帧后装死会让请求吊满 undici 的 5 分钟 bodyTimeout。
async function aggregateStreamToCanonical({ providerType, upstreamRes, clientGone, idleMs, upstreamAbort }) {
  const parse = CHUNK_PARSERS[providerType];
  const ctx = newStreamContext(null);
  idleMs = Number(idleMs) || IDLE_TIMEOUT_MS;
  let content = '';
  let finishReason = null;
  let id = null;
  let model = null;
  let cost = null;
  let normalEnd = false;
  const toolCalls = new Map(); // index -> { id, name, arguments }
  let idleTimer = null;
  const armIdle = () => {
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => upstreamAbort?.(), idleMs);
  };

  try {
    armIdle();
    for await (const dataStr of iterateSSE(upstreamRes.body)) {
      armIdle();
      if (clientGone?.signal.aborted) break;
      const parsed = parse(dataStr);
      if (!parsed) {
        const err = new Error('上游 SSE 事件不是合法 JSON');
        err.code = 'stream_malformed_event';
        throw err;
      }
      const deltas = Array.isArray(parsed) ? parsed : [parsed];
      for (const delta of deltas) {
        // 这里不能只依赖 forwardStream 的错误检查：聚合路径也必须在发出
        // 客户端响应前识别 response.failed / Anthropic error 等显式失败事件。
        const errKind = detectStreamError(delta, providerType);
        if (errKind) {
          const err = new Error(`上游流式事件报告失败: ${errKind}`);
          err.code = errKind;
          throw err;
        }
        if (delta.id && !id) id = delta.id;
        if (delta.model && !model) model = delta.model;
        if (delta.usage?.cost != null && Number.isFinite(Number(delta.usage.cost))) {
          cost = delta.usage.cost;
        }

        if (delta.type === 'usage') { stashUsage(delta, ctx); continue; }
        if (delta.type === 'text') { content += delta.text || ''; continue; }
        if (delta.type === 'tool_call_delta') {
          const cur = toolCalls.get(delta.index) || { id: null, name: null, arguments: '' };
          if (delta.id) cur.id = delta.id;
          if (delta.name != null) cur.name = delta.name;
          // 与流式编码器同一套合并规则：快照和增量是同一份参数的两种表述，
          // 盲拼会把 '{"a":1}' 变成 '{"a":1}{"a":1}'（非法 JSON）。
          cur.arguments = mergeToolArguments(cur.arguments + (delta.arguments_delta || ''), delta.arguments);
          toolCalls.set(delta.index, cur);
          continue;
        }
        if (delta.type === 'tool_call_stop') {
          // 纯快照上游（1pkapi/xqapi 的并行调用）只在收尾帧给整份参数，
          // 聚合路径也必须收下，否则非流式客户端拿到空参数。
          const cur = toolCalls.get(delta.index) || { id: null, name: null, arguments: '' };
          if (delta.id) cur.id = delta.id;
          if (delta.name != null) cur.name = delta.name;
          cur.arguments = mergeToolArguments(cur.arguments, delta.arguments);
          toolCalls.set(delta.index, cur);
          continue;
        }
        if (delta.type === 'finish') {
          finishReason = delta.finish_reason ?? finishReason;
          if (delta.usage) stashUsage(delta, ctx);
          // Responses 的 response.completed 本身就是终止事件；Chat/Anthropic
          // 仍要求后续 [DONE]/message_stop，不能仅凭 finish 判定成功。
          if (providerType === 'openai-responses' && delta.raw?.type === 'response.completed') normalEnd = true;
          continue;
        }
        if (delta.type === 'done') {
          normalEnd = true;
          break;
        }
      }
      if (normalEnd) break;
    }
  } finally {
    clearTimeout(idleTimer);
  }

  if (clientGone?.signal.aborted) return null;
  if (!normalEnd) {
    const err = new Error('上游 SSE 在正常结束事件前关闭');
    err.code = 'stream_incomplete';
    throw err;
  }

  // 兜底只在这一层做：解析层已把"上游不给名字"统一成缺失（不再塞占位名），
  // 所以这里必须先用 ensureToolName 补名，再按"有没有 id/参数"判断是不是工具
  // 调用。若照旧用 filter((x) => x.name) 过滤，畸形上游（全程不给 name）的工具
  // 调用会被静默丢弃，客户端收到"finish_reason=tool_calls 却没有任何 tool_call"
  // 的回合，静默空转。
  const tc = [...toolCalls.values()]
    .filter((x) => x.name || x.id || x.arguments)
    .map((x) => ({ id: x.id, name: ensureToolName(x.name), arguments: x.arguments || '{}' }));
  return {
    id, model, content,
    tool_calls: tc.length > 0 ? tc : null,
    // Responses 的 response.completed 只会给 'stop'，哪怕这一轮全是工具调用。
    // 非流式响应同样要让客户端知道"该跑工具了"，否则 agent 会当纯文本收尾。
    finish_reason: finishReason ?? (tc.length > 0 ? 'tool_calls' : null),
    usage: ctx._finalUsage || ctx._pendingUsage || null,
    cost,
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

  // c.model 此时已被调用方统一改回网关 ID；这里显式用 model，防御未来调用点变动
  const ctx = newStreamContext(model);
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
