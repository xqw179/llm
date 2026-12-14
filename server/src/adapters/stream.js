// 流式增量的协议互转：把任意上游的 SSE data 帧解析成 canonical delta，
// 再按客户端期望的协议重新编码成对应的 SSE data 帧。
//
// canonical delta 形状：
// - { type: 'text', text }
// - { type: 'tool_call_delta', index, id?, name?, arguments_delta? }
//   —— id/name 只出现在该 index 第一次出现时（工具调用刚开始，
//      此时 arguments_delta 为空字符串）；之后同一 index 的增量只带
//      arguments_delta（分段的 JSON 参数字符串，客户端侧拼接后才是完整参数）。
// - { type: 'tool_call_stop', index, arguments?, id?, name? }
//   —— 该 index 对应的工具调用参数已经完整，可以收尾。arguments 是上游给的
//      **完整参数快照**（Responses 的 function_call_arguments.done /
//      output_item.done 都带它），id/name 是 item 上的 call_id/工具名。
//      有些上游（1pkapi、xqapi 的并行调用）根本不发 arguments.delta，只在
//      收尾事件里给快照；编码侧必须把快照并进已累积的参数，缺了它就是
//      "工具调用参数为空" 的根因。
//      合并规则（快照与增量是同一份参数的两种表述，绝不能再拼一次）：
//        acc === snap            -> acc      （增量已经把快照讲完了）
//        acc === ''              -> snap     （纯快照上游，delta 一个都没发）
//        snap.startsWith(acc)    -> snap     （增量只是快照的前缀）
//        否则                     -> acc      （形状不认识，保留增量拼出来的）
// - { type: 'finish', finish_reason?, usage?, usage_from?, model?, id? }
// - { type: 'usage', usage, usage_from }
//   —— 只携带 usage 的前置事件（Anthropic 的 message_start 在这里报告
//      input_tokens 和缓存命中量，收尾的 message_delta 只报 output_tokens）。
//      不产生任何客户端事件，仅把 usage 暂存进 ctx，等 finish 时合并输出。
// - { type: 'done' }
// - { type: 'noop' }
//
// usage_from 标记该 usage 的原始协议口径（'openai' | 'openai-responses' |
// 'anthropic'），交给 normalize.js 的换算函数处理。早期版本靠"有没有
// prompt_tokens 字段"猜形状，缓存字段进来后这种猜测会把 Anthropic 的
// input_tokens（不含缓存）直接当成 OpenAI 的 prompt_tokens（含缓存）用，
// 算出来的输入量偏小，所以改成显式标记。
//
// 流式工具调用是本模块最复杂的部分：三个协议的“增量”粒度完全不同
// （OpenAI Chat 按 tool_calls[].function.arguments 字符串增量；Anthropic 按
// content_block_start/delta(input_json_delta)/stop 三段式；OpenAI Responses
// 按 output_item.added + function_call_arguments.delta + .done）。这里的策略是
// 解析时把它们都拍扁成上面的 tool_call_delta/tool_call_stop 两种通用事件，
// 编码时再按目标协议重建对应的分段事件，必要的跨 chunk 状态（index 映射、
// 累积的 arguments 字符串）存在 ctx 里，由 newStreamContext 创建。

import crypto from 'node:crypto';
import {
  FALLBACK_TOOL_NAME, ensureToolNameDelta, mapFinishReason,
  normalizeUsageFrom, usageToOpenAIShape, usageToAnthropicShape, usageToResponsesShape,
} from './normalize.js';

export function parseChatChunk(dataStr) {
  if (dataStr === '[DONE]') return { type: 'done' };
  let json;
  try {
    json = JSON.parse(dataStr);
  } catch {
    return null;
  }
  const choice = json.choices?.[0];
  const delta = choice?.delta || {};
  const finish = choice?.finish_reason ?? null;

  const out = [];

  // 思考增量(DeepSeek 风格 reasoning_content / OpenRouter 风格 reasoning 字符串):
  // 早期实现完全不认识这个字段,parse 后被当成空 text 丢弃。reasoning 可能是
  // 对象形状(个别供应商),只放行字符串。不要在这里提前 return:少数上游会在
  // 同一个 chunk 同时带 reasoning 和 tool_calls,两者都必须保留。
  const reasoning = delta.reasoning_content ?? (typeof delta.reasoning === 'string' ? delta.reasoning : null);
  if (reasoning) out.push({ type: 'thinking', thinking: reasoning, thinking_from: 'chat', raw: json });

  // OpenAI 通常每个 chunk 只有一个 tool_call 增量，但协议允许同一 chunk
  // 携带多个并行工具调用。逐个转成 canonical delta，不能静默丢掉后面的项。
  if (Array.isArray(delta.tool_calls) && delta.tool_calls.length > 0) {
    for (const tc of delta.tool_calls) {
      out.push({
        type: 'tool_call_delta',
        index: tc.index ?? 0,
        id: tc.id,
        name: ensureToolNameDelta(tc.function?.name),
        arguments_delta: tc.function?.arguments,
        raw: json,
      });
    }
  }

  const text = delta.content ?? '';
  const kind = text ? 'text' : finish ? 'finish' : 'noop';
  // OpenAI 在 stream_options.include_usage 下会在 finish 帧之后单独发一帧
  // { choices: [], usage: {...} }。它没有 choices[0]，按上面的判断会落进 noop
  // 被 handler 直接 continue 掉 —— 于是流式路径的 token 数和缓存命中量全丢，
  // 而这正是我们特意透传 stream_options 想拿到的东西。带 usage 的 noop 帧要
  // 改判成 'usage' 事件走 stashUsage 暂存。
  if (kind === 'noop' && json.usage) {
    out.push({ type: 'usage', usage: json.usage, usage_from: 'openai', model: json.model, id: json.id, raw: json });
  } else if (kind === 'text') {
    out.push({
      type: 'text', text, finish_reason: finish,
      usage: json.usage || null, usage_from: 'openai', model: json.model, id: json.id, raw: json,
    });
  } else if (kind === 'finish') {
    out.push({
      type: 'finish', text: '', finish_reason: finish,
      usage: json.usage || null, usage_from: 'openai', model: json.model, id: json.id, raw: json,
    });
  }
  if (out.length === 0) out.push({ type: 'noop', text: '', raw: json });
  return out.length === 1 ? out[0] : out;
}

export function parseMessagesEvent(dataStr) {
  let json;
  try {
    json = JSON.parse(dataStr);
  } catch {
    return null;
  }
  switch (json.type) {
    case 'message_start':
      // Anthropic 把输入侧 usage（含 cache_read_input_tokens /
      // cache_creation_input_tokens）放在流的第一个事件里，收尾的 message_delta
      // 只报 output_tokens。不在这里抓的话缓存命中量就永久丢了。
      if (json.message?.usage) {
        return { type: 'usage', usage: json.message.usage, usage_from: 'anthropic', raw: json };
      }
      return { type: 'noop', raw: json };
    case 'content_block_start':
      if (json.content_block?.type === 'tool_use') {
        return {
          type: 'tool_call_delta',
          index: json.index,
          id: json.content_block.id,
          name: ensureToolNameDelta(json.content_block.name),
          arguments_delta: '',
          raw: json,
        };
      }
      return { type: 'noop', raw: json }; // 文本块的 start，当前实现不需要显式处理
    case 'content_block_delta':
      if (json.delta?.type === 'input_json_delta') {
        return { type: 'tool_call_delta', index: json.index, arguments_delta: json.delta.partial_json || '', raw: json };
      }
      // 思考块的增量与签名:signature 必须原样保留,客户端多轮回传时上游靠它验签
      if (json.delta?.type === 'thinking_delta') {
        return { type: 'thinking', thinking: json.delta.thinking || '', index: json.index, thinking_from: 'anthropic', raw: json };
      }
      if (json.delta?.type === 'signature_delta') {
        return { type: 'thinking', thinking: '', signature: json.delta.signature || '', index: json.index, thinking_from: 'anthropic', raw: json };
      }
      return { type: 'text', text: json.delta?.text || '', raw: json };
    case 'content_block_stop':
      // 文本块和工具块共用同一个事件类型，这里不区分——是不是真的对应一个
      // 工具调用，由 handler.js 里维护的 index 集合在调用 encode 前过滤决定。
      return { type: 'tool_call_stop', index: json.index, raw: json };
    case 'message_delta':
      return { type: 'finish', finish_reason: json.delta?.stop_reason || null, usage: json.usage, usage_from: 'anthropic', raw: json };
    case 'message_stop':
      return { type: 'done', raw: json };
    default:
      return { type: 'noop', raw: json };
  }
}

export function parseResponsesEvent(dataStr) {
  let json;
  try {
    json = JSON.parse(dataStr);
  } catch {
    return null;
  }
  switch (json.type) {
    case 'response.output_text.delta':
      return { type: 'text', text: json.delta || '', raw: json };
    // 思考摘要增量(reasoning item):output_item.added/done 的配对由编码侧重建
    case 'response.reasoning_summary_text.delta':
      return { type: 'thinking', thinking: json.delta || '', index: json.output_index ?? 0, thinking_from: 'responses', raw: json };
    case 'response.output_item.added':
      if (json.item?.type === 'function_call') {
        return {
          type: 'tool_call_delta',
          index: json.output_index ?? 0,
          id: json.item.call_id ?? json.item.id,
          name: ensureToolNameDelta(json.item.name),
          arguments_delta: '',
          raw: json,
        };
      }
      return { type: 'noop', raw: json };
    case 'response.function_call_arguments.delta':
      return { type: 'tool_call_delta', index: json.output_index ?? 0, arguments_delta: json.delta || '', raw: json };
    // 有的上游（1pkapi / xqapi 的并行工具调用）完全不发 arguments.delta，
    // 只在 arguments.done 里给一份**完整**参数快照；旧的 default 分支把它当
    // noop 丢掉，于是客户端拿到的是空参数（"file_path is missing"）。
    // 这里把快照交给编码侧合并，不做 +=。
    case 'response.function_call_arguments.done': {
      const args = json.arguments ?? '';
      if (!args) return { type: 'noop', raw: json };
      return {
        type: 'tool_call_stop',
        index: json.output_index ?? 0,
        arguments: args,
        id: json.item_id ?? null,
        // 空串在这里必须降级成"缺失"（null），否则编码侧会把它当成新名字。
        name: ensureToolNameDelta(json.name) ?? null,
        raw: json,
      };
    }
    case 'response.output_item.done':
      if (json.item?.type === 'function_call') {
        return {
          type: 'tool_call_stop',
          index: json.output_index ?? 0,
          // item 上是权威快照：incremental 上游也能靠它校验/补齐累积串
          arguments: json.item.arguments ?? null,
          id: json.item.call_id ?? json.item.id ?? null,
          name: ensureToolNameDelta(json.item.name) ?? null,
          raw: json,
        };
      }
      // reasoning item 的收尾也走 tool_call_stop:它是"通用 item done"信号,
      // 由编码侧按 item 类型决定怎么收
      if (json.item?.type === 'reasoning') {
        return { type: 'tool_call_stop', index: json.output_index ?? 0, raw: json };
      }
      return { type: 'noop', raw: json };
    case 'response.completed':
      return {
        type: 'finish',
        finish_reason: 'stop',
        usage: json.response?.usage,
        usage_from: 'openai-responses',
        model: json.response?.model,
        id: json.response?.id,
        raw: json,
      };
    default:
      return { type: 'noop', raw: json };
  }
}

// ---- canonical delta -> 各协议 SSE data 帧字符串（不含 "data: " 前缀和空行） ----

// 合并"已累积的增量"与"上游给的完整快照"。规则见文件头：快照和增量是同一份
// 参数的两种表述，绝不能盲拼（"{"a":1}" + "{"a":1}" 会变成非法 JSON）。
export function mergeToolArguments(acc, snapshot) {
  const cur = acc || '';
  const snap = typeof snapshot === 'string' ? snapshot : '';
  if (!snap) return cur;
  if (!cur) return snap;
  if (cur === snap) return cur;
  if (snap.startsWith(cur)) return snap;
  return cur;
}

// 把一帧的参数（增量 或 快照）并进 ctx._toolArgs，返回**还需要补发给客户端**
// 的那一段。三个编码器共用：增量上游返回增量本身，纯快照上游返回整份参数
// （此前它一个 delta 都没发过），已经发完则返回空串（不再重复发）。
function absorbToolArguments(ctx, index, deltaArguments, snapshot) {
  const prev = ctx._toolArgs.get(index) || '';
  const appended = deltaArguments ? prev + deltaArguments : prev;
  const next = snapshot == null ? appended : mergeToolArguments(appended, snapshot);
  ctx._toolArgs.set(index, next);
  return next.startsWith(prev) ? next.slice(prev.length) : '';
}

// 流式工具名的唯一"出口裁决函数"：解析层（ensureToolNameDelta）只把空串翻译成
// 缺失，真正的兜底在这里，并且按"是不是第一次见到该 index"区分两种情形：
//   - 第一次见到（ctx 里还没有名字）：缺失就兜底成 unknown_tool，保证客户端
//     至少拿到一个非空 name，而不是一个没有 name 的 tool_use/function_call；
//   - 已经见过名字：后续帧的缺失/空串**必须原样当作"没有新名字"**，绝不覆盖。
//     这正是 2026-11-02 xqapi 脏数据的病灶：后续帧带空串，旧实现把它兜底成
//     unknown_tool 并逐帧下发，客户端 SDK 聚合时用后到的值覆盖首帧真实名。
function resolveStreamToolName(ctx, index, name) {
  const prevName = ctx._toolNames.get(index);
  if (typeof name === 'string' && name.trim() !== '') {
    ctx._toolNames.set(index, name);
    return name;
  }
  if (prevName) return undefined; // 已有名字，本帧没有新名字 → 什么都不发
  ctx._toolNames.set(index, FALLBACK_TOOL_NAME);
  return FALLBACK_TOOL_NAME;
}

export function encodeAsChatChunk(delta, ctx) {
  if (delta.type === 'done') return '[DONE]';

  if (delta.type === 'thinking') {
    // 思考增量对 chat 客户端是纯展示信息(DeepSeek 风格 reasoning_content),
    // 任何来源都兼容——包括 anthropic/responses 源。空帧(如只带签名的
    // signature_delta)不产生输出。历史回传时网关会自动剥掉,无副作用。
    if (!delta.thinking) return null;
    return JSON.stringify({
      id: ctx.id,
      object: 'chat.completion.chunk',
      created: ctx.created,
      model: ctx.model,
      choices: [{ index: 0, delta: { reasoning_content: delta.thinking }, finish_reason: null }],
    });
  }

  if (delta.type === 'tool_call_delta') {
    const toolCall = { index: delta.index };
    if (delta.id) {
      toolCall.id = delta.id;
      toolCall.type = 'function';
    }
    // 参数一律过 absorbToolArguments：它负责把"增量"和"完整快照"合成一份，
    // 并算出相对上一帧真正需要补发的片段。纯快照上游（不发 arguments.delta）
    // 在这里一次性吐出整份参数，而不是像旧版那样什么都不吐。
    const argsDelta = absorbToolArguments(ctx, delta.index, delta.arguments_delta, delta.arguments);
    // 名字走 resolveStreamToolName：首帧缺失才兜底，后续帧不会用占位名覆盖真名。
    const toolName = resolveStreamToolName(ctx, delta.index, delta.name);
    if (toolName != null || delta.arguments_delta != null || argsDelta) {
      toolCall.function = {};
      if (toolName != null) toolCall.function.name = toolName;
      // 首帧故意保留空串 arguments：OpenAI SDK 靠它认定"这是一个工具调用帧"。
      if (argsDelta) toolCall.function.arguments = argsDelta;
      else if (delta.arguments_delta != null) toolCall.function.arguments = '';
    }
    return JSON.stringify({
      id: ctx.id,
      object: 'chat.completion.chunk',
      created: ctx.created,
      model: ctx.model,
      choices: [{ index: 0, delta: { tool_calls: [toolCall] }, finish_reason: null }],
    });
  }
  if (delta.type === 'tool_call_stop') {
    // OpenAI Chat 协议没有独立的"工具块结束"事件，但**可能在这一帧才拿到**
    // 参数快照（Responses 的 function_call_arguments.done / output_item.done）。
    // 有未发出的参数就补一帧普通 tool_calls 增量，否则安静收尾。
    // 注意只有真的带了参数才 absorb：reasoning item 的收尾也走这个事件，
    // 无参数时把它记进 _toolArgs 会让纯思考轮次被误判成工具轮次。
    if (delta.arguments == null && ensureToolNameDelta(delta.name) == null) return null;
    // 收尾帧可能才第一次带来名字（Responses 的 .done 带 item 快照）；
    // 已有名字时不会被空串/非字符串覆盖，也不会重复下发。
    const stopName = resolveStreamToolName(ctx, delta.index, delta.name);
    const argsDelta = absorbToolArguments(ctx, delta.index, '', delta.arguments);
    if (!argsDelta && stopName == null) return null;
    const toolCall = { index: delta.index, function: {} };
    if (delta.id) {
      toolCall.id = delta.id;
      toolCall.type = 'function';
    }
    if (stopName != null) toolCall.function.name = stopName;
    if (argsDelta) toolCall.function.arguments = argsDelta;
    return JSON.stringify({
      id: ctx.id,
      object: 'chat.completion.chunk',
      created: ctx.created,
      model: ctx.model,
      choices: [{ index: 0, delta: { tool_calls: [toolCall] }, finish_reason: null }],
    });
  }

  const payload = {
    id: ctx.id,
    object: 'chat.completion.chunk',
    created: ctx.created,
    model: ctx.model,
    choices: [
      {
        index: 0,
        delta: delta.type === 'text' ? { content: delta.text } : {},
        // 上游（尤其 Responses 的 response.completed）常常只给一个笼统的
        // 'stop'，可这一轮明明发了工具调用。客户端靠 finish_reason 决定
        // "继续跑工具" 还是 "结束回合"，报 stop 会让 agent 直接收工不执行
        // 工具。resolveStreamFinishReason 负责这层修正。
        finish_reason: delta.type === 'finish' ? resolveStreamFinishReason(delta, ctx, 'chat', 'stop') : null,
      },
    ],
  };
  const usage = resolveUsage(delta, ctx);
  if (usage) {
    payload.usage = usageToOpenAIShape(usage);
    // 标记 usage 已随数据帧发出:OpenAI 系上游常把 usage 放在 finish 之后的
    // 独立尾帧,handler 据此决定要不要在 [DONE] 前补一帧 usage,避免重发
    ctx._chatUsageSent = true;
  }
  return JSON.stringify(payload);
}

// Anthropic 的流式协议对事件顺序有硬要求：message_start 必须是第一个事件，
// 每个 content block 必须有配对的 content_block_start / content_block_stop，
// 最后才是 message_delta + message_stop。官方 SDK 的解析器收到 content_block_delta
// 而没有对应的 start 会直接抛 "Expected content block to be present"。
//
// 早期实现只发 delta / stop / message_delta / message_stop，既不发 message_start
// 也不给文本块发 content_block_start —— 连 anthropic 上游直通也会被吃掉（parse
// 侧把这两个事件转成 usage/noop，编码侧又不重建），导致纯文本流对 Anthropic
// SDK / Claude Code 完全不可用。
//
// 因为一个 canonical delta 可能需要展开成多个 Anthropic 事件（例如第一个文本
// delta 要先补 message_start + content_block_start），这里返回数组，由
// handler 的 writeEncoded 逐个写出。
export function encodeAsMessagesEvent(delta, ctx) {
  const out = [];

  // message_start 必须最先发一次。usage 用当前已知值，Anthropic 自己也是在
  // message_start 里给一个初始 usage，后续用 message_delta 累计修正。
  const ensureMessageStart = () => {
    if (ctx._anthropicMessageStarted) return;
    ctx._anthropicMessageStarted = true;
    out.push({
      event: 'message_start',
      data: JSON.stringify({
        type: 'message_start',
        message: {
          id: ctx.id,
          type: 'message',
          role: 'assistant',
          model: ctx.model,
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage: usageToAnthropicShape(ctx._pendingUsage) || { input_tokens: 0, output_tokens: 0 },
        },
      }),
    });
  };

  // 文本块的 index 不再硬编码 0:思考块(thinking)可能已按上游原始 index 占位
  // (通常占 0),文本块按需分配自己的 index,保证任何块的 start/stop 都配对
  const ensureTextBlockOpen = () => {
    if (ctx._anthropicTextBlockOpen) return;
    ctx._anthropicTextBlockOpen = true;
    if (ctx._anthropicTextBlockIndex == null) {
      ctx._anthropicTextBlockIndex = ctx._anthropicThinkingBlocks.size > 0 ? ctx._anthropicNextBlockIndex++ : 0;
    }
    out.push({
      event: 'content_block_start',
      data: JSON.stringify({
        type: 'content_block_start',
        index: ctx._anthropicTextBlockIndex,
        content_block: { type: 'text', text: '' },
      }),
    });
  };

  const closeTextBlock = () => {
    if (!ctx._anthropicTextBlockOpen) return;
    ctx._anthropicTextBlockOpen = false;
    out.push({ event: 'content_block_stop', data: JSON.stringify({ type: 'content_block_stop', index: ctx._anthropicTextBlockIndex }) });
  };

  const openPendingToolBlock = (srcIndex, pending, allowFallback = false) => {
    const name = pending.name || (allowFallback ? FALLBACK_TOOL_NAME : null);
    const hasId = typeof pending.id === 'string' && pending.id.trim() !== '';
    const id = hasId ? pending.id : (allowFallback ? `toolu_${ctx.id}_${srcIndex}` : null);
    if (!name || !id) return null;
    closeTextBlock();
    const blockIndex = ctx._anthropicNextBlockIndex++;
    ctx._anthropicPendingTools.delete(srcIndex);
    ctx._anthropicBlockMap.set(srcIndex, blockIndex);
    ctx._toolNames.set(srcIndex, name);
    out.push({
      event: 'content_block_start',
      data: JSON.stringify({
        type: 'content_block_start',
        index: blockIndex,
        content_block: { type: 'tool_use', id, name, input: {} },
      }),
    });
    if (pending.arguments) {
      out.push({
        event: 'content_block_delta',
        data: JSON.stringify({
          type: 'content_block_delta',
          index: blockIndex,
          delta: { type: 'input_json_delta', partial_json: pending.arguments },
        }),
      });
    }
    return blockIndex;
  };

  const flushPendingToolBlock = (srcIndex) => {
    const pending = ctx._anthropicPendingTools.get(srcIndex);
    if (!pending) return null;
    return openPendingToolBlock(srcIndex, pending, true);
  };

  const flushPendingToolBlocks = (exceptIndex = null) => {
    for (const srcIndex of ctx._anthropicPendingTools.keys()) {
      if (srcIndex !== exceptIndex) flushPendingToolBlock(srcIndex);
    }
  };

  // 收尾前把还开着的工具块与思考块也关掉，避免留下没有 stop 的块
  const closeOpenToolBlocks = () => {
    flushPendingToolBlocks();
    for (const [srcIndex, blockIndex] of ctx._anthropicBlockMap) {
      if (ctx._anthropicClosedBlocks.has(srcIndex)) continue;
      ctx._anthropicClosedBlocks.add(srcIndex);
      out.push({ event: 'content_block_stop', data: JSON.stringify({ type: 'content_block_stop', index: blockIndex }) });
    }
    for (const [, state] of ctx._anthropicThinkingBlocks) {
      if (state.closed) continue;
      state.closed = true;
      out.push({ event: 'content_block_stop', data: JSON.stringify({ type: 'content_block_stop', index: state.blockIndex }) });
    }
  };

  // 思考块:只在同协议(anthropic 源)转发。签名必须原样保留,客户端多轮回传时
  // 上游靠它验签;其他来源(chat/responses)的思考没有 Anthropic 签名,转发出去
  // 会在客户端回传历史时被上游拒收,直接丢弃。块 index 沿用上游原始编号。
  if (delta.type === 'thinking') {
    if (delta.thinking_from !== 'anthropic') return null;
    ensureMessageStart();
    flushPendingToolBlocks();
    const key = delta.index ?? 0;
    let state = ctx._anthropicThinkingBlocks.get(key);
    if (!state) {
      ctx._anthropicNextBlockIndex = Math.max(ctx._anthropicNextBlockIndex, key + 1);
      state = { blockIndex: key, closed: false };
      ctx._anthropicThinkingBlocks.set(key, state);
      out.push({
        event: 'content_block_start',
        data: JSON.stringify({
          type: 'content_block_start',
          index: state.blockIndex,
          content_block: { type: 'thinking', thinking: '' },
        }),
      });
    }
    if (delta.thinking) {
      out.push({
        event: 'content_block_delta',
        data: JSON.stringify({
          type: 'content_block_delta',
          index: state.blockIndex,
          delta: { type: 'thinking_delta', thinking: delta.thinking },
        }),
      });
    }
    if (delta.signature != null) {
      out.push({
        event: 'content_block_delta',
        data: JSON.stringify({
          type: 'content_block_delta',
          index: state.blockIndex,
          delta: { type: 'signature_delta', signature: delta.signature },
        }),
      });
    }
    return out;
  }

  if (delta.type === 'tool_call_delta') {
    ensureMessageStart();
    const pending = ctx._anthropicPendingTools.get(delta.index);
    const isFirstSeen = !ctx._anthropicBlockMap.has(delta.index) && !pending;
    // 参数先过 absorb，纯快照上游在这里就能拿到整份参数
    const argsDelta = absorbToolArguments(ctx, delta.index, delta.arguments_delta, delta.arguments);
    if (isFirstSeen) {
      const name = ensureToolNameDelta(delta.name);
      const pending = {
        id: delta.id,
        name,
        arguments: argsDelta || '',
      };
      ctx._anthropicPendingTools.set(delta.index, pending);
      // Anthropic 的 tool_use.name/id 在 start 之后无法修正，所以首帧无名时
      // 必须只缓冲参数，不能先发占位名——真名到达后再开块（见下面的 pending
      // 分支）。只有真名已到才立即开块，此时缺 id 就补一个稳定占位 id。
      if (name) {
        flushPendingToolBlocks(delta.index);
        openPendingToolBlock(delta.index, pending, true);
      }
      return out;
    }
    if (pending) {
      if (!pending.name) pending.name = ensureToolNameDelta(delta.name);
      if (argsDelta) pending.arguments += argsDelta;
      if (pending.name) {
        // 真名到了：先把更早缓冲的工具块按占位冲出去，再以真名开这一块。
        flushPendingToolBlocks(delta.index);
        openPendingToolBlock(delta.index, pending, true);
      }
      // 仍然无名：继续缓冲参数，等真名、其它内容或收尾来决定名字。
      return out.length ? out : null;
    }
    if (!argsDelta) return null; // 纯快照的上游在 stop 帧才给参数，这里没有增量
    const blockIndex = ctx._anthropicBlockMap.get(delta.index);
    out.push({
      event: 'content_block_delta',
      data: JSON.stringify({
        type: 'content_block_delta',
        index: blockIndex,
        delta: { type: 'input_json_delta', partial_json: argsDelta },
      }),
    });
    return out;
  }

  if (delta.type === 'tool_call_stop') {
    // anthropic 源的 content_block_stop 统一映射成这个 canonical:先看是不是
    // 思考块的收尾,再走工具块
    const thinkState = ctx._anthropicThinkingBlocks.get(delta.index);
    if (thinkState) {
      if (!thinkState.closed) {
        thinkState.closed = true;
        out.push({ event: 'content_block_stop', data: JSON.stringify({ type: 'content_block_stop', index: thinkState.blockIndex }) });
      }
      return out;
    }
    if (ctx._anthropicBlockMap.has(delta.index)) {
      const blockIndex = ctx._anthropicBlockMap.get(delta.index);
      const argsDelta = absorbToolArguments(ctx, delta.index, '', delta.arguments);
      if (argsDelta) {
        out.push({
          event: 'content_block_delta',
          data: JSON.stringify({
            type: 'content_block_delta',
            index: blockIndex,
            delta: { type: 'input_json_delta', partial_json: argsDelta },
          }),
        });
      }
      if (!ctx._anthropicClosedBlocks.has(delta.index)) {
        ctx._anthropicClosedBlocks.add(delta.index);
        out.push({ event: 'content_block_stop', data: JSON.stringify({ type: 'content_block_stop', index: blockIndex }) });
      }
      return out.length ? out : null;
    }
    const pending = ctx._anthropicPendingTools.get(delta.index);
    if (pending) {
      if (!pending.name) pending.name = ensureToolNameDelta(delta.name);
      const argsDelta = absorbToolArguments(ctx, delta.index, '', delta.arguments);
      if (argsDelta) pending.arguments += argsDelta;
      flushPendingToolBlocks(delta.index);
      openPendingToolBlock(delta.index, pending, true);
      return out;
    }
    return null; // 未见过的 stop（如 thinking/text）不应制造工具块
  }

  if (delta.type === 'text') {
    ensureMessageStart();
    // Anthropic 不能在 tool_use 开始后改名；若文本抢先推进流，就为仍无名的工具
    // 立即开块并兜底，避免稍后的真名改变已观察到的事件顺序。
    flushPendingToolBlocks();
    ensureTextBlockOpen();
    out.push({
      event: 'content_block_delta',
      data: JSON.stringify({
        type: 'content_block_delta',
        index: ctx._anthropicTextBlockIndex,
        delta: { type: 'text_delta', text: delta.text },
      }),
    });
    return out;
  }

  if (delta.type === 'finish') {
    ensureMessageStart(); // 空回复也必须有 message_start
    closeTextBlock();
    closeOpenToolBlocks();
    out.push({
      event: 'message_delta',
      data: JSON.stringify({
        type: 'message_delta',
        delta: { stop_reason: resolveStreamFinishReason(delta, ctx, 'messages', 'end_turn') },
        usage: usageToAnthropicShape(resolveUsage(delta, ctx)),
      }),
    });
    return out;
  }

  if (delta.type === 'done') {
    ensureMessageStart();
    closeTextBlock();
    closeOpenToolBlocks();
    out.push({ event: 'message_stop', data: JSON.stringify({ type: 'message_stop' }) });
    return out;
  }

  return null;
}

// Responses 协议对事件序列同样有要求:response.created 开头,每个 output item
// 要有配对的 output_item.added / output_item.done,文本要经 output_text.delta,
// 最后 response.completed 必须携带完整 output 数组。openai SDK 的
// stream.finalResponse() 与 Codex 等客户端从 completed 事件里取最终结果——
// 早期实现只发零散的 delta 和一个不带 output 的 completed,严格客户端拿不到
// 完整 item。这里按目标协议重建完整序列,一个 canonical delta 可能展开成
// 多个事件,统一返回数组由 handler 的 writeEncoded 逐个写出。
export function encodeAsResponsesEvent(delta, ctx) {
  const out = [];

  // response.created 必须先于一切 item 事件,只发一次
  const ensureCreated = () => {
    if (ctx._responsesCreated) return;
    ctx._responsesCreated = true;
    out.push({
      event: 'response.created',
      data: JSON.stringify({
        type: 'response.created',
        response: { id: ctx.id, object: 'response', model: ctx.model, status: 'in_progress', output: [] },
      }),
    });
  };

  // 文本 message item 的配对开启:第一个 text delta 前补 output_item.added。
  // item.id 与事件里的 item_id 是官方 SDK 累加器的身份键,缺失会被
  // ResponseStream 直接拒绝("expected a non-empty output item id")。
  const ensureMessageItem = () => {
    if (ctx._responsesMessageItem) return;
    const item = { id: `msg_${ctx.id}_${ctx._responsesNextOutputIndex}`, type: 'message', role: 'assistant', status: 'in_progress', content: [] };
    const outputIndex = ctx._responsesNextOutputIndex++;
    ctx._responsesMessageItem = { item, outputIndex, partAdded: false };
    ctx._responsesOutputItems.push(item);
    out.push({
      event: 'response.output_item.added',
      data: JSON.stringify({ type: 'response.output_item.added', output_index: outputIndex, item }),
    });
  };

  // 官方协议里文本增量挂在 content part(index 0)上:先有 content_part.added
  // 创建槽位,output_text.delta 才有落点,SDK 累加器按 content_index 校验
  const ensureContentPart = () => {
    const state = ctx._responsesMessageItem;
    if (!state || state.partAdded) return;
    state.partAdded = true;
    out.push({
      event: 'response.content_part.added',
      data: JSON.stringify({
        type: 'response.content_part.added',
        item_id: state.item.id, output_index: state.outputIndex, content_index: 0,
        part: { type: 'output_text', text: '', annotations: [] },
      }),
    });
  };

  // 关闭打开中的 message item:补 output_text.done + content_part.done +
  // output_item.done,让 completed 的 output 里是内容完整、状态 completed 的 item
  const closeMessageItem = () => {
    if (!ctx._responsesMessageItem) return;
    const { item, outputIndex } = ctx._responsesMessageItem;
    item.content = [{ type: 'output_text', text: ctx._responsesTextAccum, annotations: [] }];
    item.status = 'completed';
    out.push({
      event: 'response.output_text.done',
      data: JSON.stringify({ type: 'response.output_text.done', item_id: item.id, output_index: outputIndex, content_index: 0, text: ctx._responsesTextAccum }),
    });
    out.push({
      event: 'response.content_part.done',
      data: JSON.stringify({
        type: 'response.content_part.done',
        item_id: item.id, output_index: outputIndex, content_index: 0,
        part: { type: 'output_text', text: ctx._responsesTextAccum, annotations: [] },
      }),
    });
    out.push({
      event: 'response.output_item.done',
      data: JSON.stringify({ type: 'response.output_item.done', output_index: outputIndex, item }),
    });
    ctx._responsesMessageItem = null;
  };

  // 关闭还没收到显式 stop 的工具 item(收尾兜底),避免 completed 带着
  // in_progress 的 item。stop/快照帧可能带来整份参数，先并进去再收尾，
  // 否则 response.completed 的 output[].arguments 还是空串。
  const closeToolItem = (state, delta) => {
    if (state.closed) return;
    state.closed = true;
    // 收尾帧可能才第一次带来可信的名字（Responses 的 .done 带 item 快照）。
    // 空串一律忽略；若到收尾时 item 仍然没有名字，补占位名，别把 null 交给客户端。
    if (typeof delta?.name === 'string' && delta.name.trim() !== '') {
      state.item.name = delta.name;
      ctx._toolNames.set(delta.index, delta.name);
    } else if (!state.item.name) {
      state.item.name = FALLBACK_TOOL_NAME;
      ctx._toolNames.set(delta.index, FALLBACK_TOOL_NAME);
    }
    if (delta?.arguments != null) {
      const argsDelta = absorbToolArguments(ctx, delta.index, '', delta.arguments);
      if (argsDelta) {
        state.item.arguments += argsDelta;
        out.push({
          event: 'response.function_call_arguments.delta',
          data: JSON.stringify({ type: 'response.function_call_arguments.delta', item_id: state.item.id, output_index: state.outputIndex, delta: argsDelta }),
        });
      }
    }
    state.item.status = 'completed';
    out.push({
      event: 'response.function_call_arguments.done',
      data: JSON.stringify({ type: 'response.function_call_arguments.done', item_id: state.item.id, output_index: state.outputIndex, arguments: state.item.arguments }),
    });
    out.push({
      event: 'response.output_item.done',
      data: JSON.stringify({ type: 'response.output_item.done', output_index: state.outputIndex, item: state.item }),
    });
  };

  if (delta.type === 'tool_call_delta') {
    ensureCreated();
    let state = ctx._responsesToolItems.get(delta.index);
    if (!state) {
      // name 走 resolveStreamToolName：上游首帧就没给名字时才兜底成占位名，
      // 正常情况下首帧就有真名。Responses 的 item 一旦 output_item.added 发出去，
      // 客户端就认这个 name 了，所以这里不能留 null（严格客户端会当成
      // "匿名 function_call" 直接报错）。
      const itemName = resolveStreamToolName(ctx, delta.index, delta.name) ?? null;
      const item = { id: `fc_${ctx.id}_${delta.index}`, type: 'function_call', call_id: delta.id ?? null, name: itemName, arguments: '', status: 'in_progress' };
      const outputIndex = ctx._responsesNextOutputIndex++;
      state = { item, outputIndex, closed: false };
      ctx._responsesToolItems.set(delta.index, state);
      ctx._responsesOutputItems.push(item);
      out.push({
        event: 'response.output_item.added',
        data: JSON.stringify({ type: 'response.output_item.added', output_index: outputIndex, item }),
      });
    } else if (typeof delta.name === 'string' && delta.name.trim() !== '') {
      // 只在真的有新名字时更新。空串和非字符串绝不能污染客户端状态。
      state.item.name = delta.name;
    }
    // 参数走统一的吸收逻辑：纯快照上游（只有 .done 带 arguments）在这里就
    // 补出整份参数，增量上游照旧逐段转发。
    const argsDelta = absorbToolArguments(ctx, delta.index, delta.arguments_delta, delta.arguments);
    if (argsDelta) {
      state.item.arguments += argsDelta;
      out.push({
        event: 'response.function_call_arguments.delta',
        data: JSON.stringify({ type: 'response.function_call_arguments.delta', item_id: state.item.id, output_index: state.outputIndex, delta: argsDelta }),
      });
    }
    return out;
  }

  // 思考摘要 item:只在同协议(responses 源)转发。事件形态镜像真实上游:
  // output_item.added → reasoning_summary_part.added → summary_text.delta →
  // (收尾)summary_text.done → part.done → output_item.done
  if (delta.type === 'thinking') {
    if (delta.thinking_from !== 'responses') return null;
    ensureCreated();
    const key = delta.index ?? 0;
    let state = ctx._responsesThinkingItems.get(key);
    if (!state) {
      const item = { id: `rs_${ctx.id}_${key}`, type: 'reasoning', summary: [] };
      const outputIndex = ctx._responsesNextOutputIndex++;
      state = { item, outputIndex, text: '', closed: false };
      ctx._responsesThinkingItems.set(key, state);
      ctx._responsesOutputItems.push(item);
      out.push({
        event: 'response.output_item.added',
        data: JSON.stringify({ type: 'response.output_item.added', output_index: outputIndex, item }),
      });
      out.push({
        event: 'response.reasoning_summary_part.added',
        data: JSON.stringify({
          type: 'response.reasoning_summary_part.added',
          item_id: item.id, output_index: outputIndex, summary_index: 0,
          part: { type: 'summary_text', text: '' },
        }),
      });
    }
    if (delta.thinking) {
      state.text += delta.thinking;
      out.push({
        event: 'response.reasoning_summary_text.delta',
        data: JSON.stringify({
          type: 'response.reasoning_summary_text.delta',
          item_id: state.item.id, output_index: state.outputIndex, summary_index: 0,
          delta: delta.thinking,
        }),
      });
    }
    return out;
  }

  if (delta.type === 'tool_call_stop') {
    // reasoning item 的收尾(tool_call_stop 承担通用 item done 信号)
    const thinkState = ctx._responsesThinkingItems.get(delta.index);
    if (thinkState && !thinkState.closed) {
      thinkState.closed = true;
      thinkState.item.summary = [{ type: 'summary_text', text: thinkState.text }];
      out.push({
        event: 'response.reasoning_summary_text.done',
        data: JSON.stringify({
          type: 'response.reasoning_summary_text.done',
          item_id: thinkState.item.id, output_index: thinkState.outputIndex, summary_index: 0,
          text: thinkState.text,
        }),
      });
      out.push({
        event: 'response.reasoning_summary_part.done',
        data: JSON.stringify({
          type: 'response.reasoning_summary_part.done',
          item_id: thinkState.item.id, output_index: thinkState.outputIndex, summary_index: 0,
          part: { type: 'summary_text', text: thinkState.text },
        }),
      });
      out.push({
        event: 'response.output_item.done',
        data: JSON.stringify({ type: 'response.output_item.done', output_index: thinkState.outputIndex, item: thinkState.item }),
      });
      return out;
    }
    const state = ctx._responsesToolItems.get(delta.index);
    if (state) closeToolItem(state, delta);
    return out;
  }

  if (delta.type === 'text') {
    ensureCreated();
    ensureMessageItem();
    ensureContentPart();
    ctx._responsesTextAccum += delta.text || '';
    out.push({
      event: 'response.output_text.delta',
      data: JSON.stringify({ type: 'response.output_text.delta', item_id: ctx._responsesMessageItem.item.id, output_index: ctx._responsesMessageItem.outputIndex, content_index: 0, delta: delta.text }),
    });
    return out;
  }

  if (delta.type === 'finish') {
    ensureCreated();
    closeMessageItem();
    for (const state of ctx._responsesToolItems.values()) closeToolItem(state);
    // 上游没发显式收尾的思考 item:统一补齐,completed 的 output 里不留半开 item
    for (const state of ctx._responsesThinkingItems.values()) {
      if (state.closed) continue;
      state.closed = true;
      state.item.summary = [{ type: 'summary_text', text: state.text }];
      out.push({
        event: 'response.reasoning_summary_text.done',
        data: JSON.stringify({
          type: 'response.reasoning_summary_text.done',
          item_id: state.item.id, output_index: state.outputIndex, summary_index: 0,
          text: state.text,
        }),
      });
      out.push({
        event: 'response.output_item.done',
        data: JSON.stringify({ type: 'response.output_item.done', output_index: state.outputIndex, item: state.item }),
      });
    }
    out.push({
      event: 'response.completed',
      data: JSON.stringify({
        type: 'response.completed',
        response: {
          id: ctx.id,
          object: 'response',
          model: ctx.model,
          status: 'completed',
          output: ctx._responsesOutputItems,
          usage: usageToResponsesShape(resolveUsage(delta, ctx)),
        },
      }),
    });
    return out;
  }
  return null;
}

export function newStreamContext(model) {
  return {
    id: `llgw-${crypto.randomUUID()}`,
    model,
    created: Math.floor(Date.now() / 1000),
    // 以下字段只在编码目标协议需要“记住跨 chunk 状态”时用到：
    // Anthropic 目标：源 index -> 分配的 content block index（从 1 开始，
    // 0 留给文本流，和文本编码里硬编码的 index:0 保持一致）。
    _anthropicBlockMap: new Map(),
    _anthropicPendingTools: new Map(),
    _anthropicNextBlockIndex: 1,
    // Anthropic 事件序列的合法性状态：message_start 只能发一次，文本块要
    // 配对 start/stop，工具块不能重复 stop。
    _anthropicMessageStarted: false,
    _anthropicTextBlockOpen: false,
    _anthropicClosedBlocks: new Set(),
    // 思考块透传:anthropic 目标按上游原始块 index 记录(块配对 start/stop);
    // 文本块的 index 按需分配,避开思考块占用的编号
    _anthropicThinkingBlocks: new Map(),
    _anthropicTextBlockIndex: null,
    // Responses 目标:思考摘要 item,按 output_index 记录
    _responsesThinkingItems: new Map(),
    // Responses 目标：完整事件序列状态。_responsesToolItems 记录每个 canonical
    // 工具 index 的 item 对象与输出槽位（arguments 直接累积在 item 上）；
    // _responsesOutputItems 按开启顺序累积全部 item，供 response.completed
    // 携带完整 output 数组；_responsesNextOutputIndex 保证 item 槽位唯一递增
    // （文本 item 和工具 item 混排时不再与 canonical 的工具 index 冲突）。
    _responsesToolItems: new Map(),
    _responsesOutputItems: [],
    _responsesNextOutputIndex: 0,
    _responsesCreated: false,
    _responsesMessageItem: null,
    _responsesTextAccum: '',
    // 按 canonical 工具 index 累积的参数字符串。三个协议的编码器都靠它：
    // 既用于"已发出的前缀"判重（快照上游不能重复发整份参数），也是
    // 收尾时判断这一轮到底有没有工具调用的依据（finish_reason 修正）。
    _toolArgs: new Map(),
    // 每个 canonical 工具 index 已经"对客户端生效"的名字，由
    // resolveStreamToolName 维护。用途只有一个：区分"这个工具还从没下发过名字"
    // 和"已经有名字了、后续帧的空串只是噪声"。前者要兜底，后者必须无视，
    // 否则上游每帧的空 name 会把首帧真名覆盖成占位名。
    _toolNames: new Map(),
    // 上游在流中途（Anthropic 的 message_start）先报过一次的 usage，
    // 等收尾事件到达时与之合并，见 resolveUsage。
    _pendingUsage: null,
    // 合并后的最终 usage，供请求日志读取缓存命中量。
    _finalUsage: null,
    // chat 目标:usage 是否已随某个 chunk 发出(finish 帧带 usage 时为 true),
    // handler 在 [DONE] 前补发 usage 尾帧时用它防止重发
    _chatUsageSent: false,
  };
}

// 流式收尾信号的协议间对齐。工具调用完成（tool_calls/tool_use）两侧枚举
// 不同必须显式映射；文本收尾（stop/end_turn/length/max_tokens 等）复用
// normalize.js 的 mapFinishReason 做同样的语义映射，避免非流式与流式两套
// 转换对同一个值给出不同的解释。
function normalizeFinishReason(reason, targetKind) {
  const isToolFinish = reason === 'tool_calls' || reason === 'tool_use';
  if (isToolFinish) {
    if (targetKind === 'chat') return 'tool_calls';
    if (targetKind === 'messages') return 'tool_use';
    return reason;
  }
  return mapFinishReason(reason, targetKind) ?? reason;
}

// finish 事件的 reason 只有在"上游明确说了"时才可信。Responses 的
// response.completed 永远只会给 'stop'（连工具轮次也是），直接透传会让客户端
// 以为这一轮是纯文本收尾、不去执行工具。所以这里补一层：本轮已经发过工具调用
// 而上游给的又是通用收尾词时，按目标协议改报工具收尾。length/max_tokens/
// content_filter 这类有独立语义的原因保持原样，不能被工具调用覆盖。
const GENERIC_FINISH = new Set([null, undefined, 'stop', 'end_turn', 'complete']);
function resolveStreamFinishReason(delta, ctx, targetKind, fallback) {
  const raw = delta?.finish_reason;
  if (ctx._toolArgs?.size && GENERIC_FINISH.has(raw)) {
    return targetKind === 'chat' ? 'tool_calls' : 'tool_use';
  }
  return normalizeFinishReason(raw, targetKind) || fallback;
}

// 上游在收尾事件之前/之后单独报告的 usage 暂存进 ctx。两种上游都会走这里：
//   Anthropic：message_start 先报输入侧 + 缓存明细，message_delta 只报 output。
//   OpenAI：finish 帧之后才补一帧只带 usage 的 chunk（include_usage 开启时）。
// 由 handler.js 在 encode 之前调用：这类事件不产生客户端输出。同时把合并结果
// 落到 _finalUsage，因为 OpenAI 那一帧到得比 finish 晚，resolveUsage 已经没有
// 机会再跑一次，日志要靠这里才拿得到 token 数和缓存命中量。
export function stashUsage(delta, ctx) {
  if (!delta?.usage) return;
  const incoming = normalizeUsageFrom(delta.usage, delta.usage_from);
  ctx._pendingUsage = incoming;
  ctx._finalUsage = mergeUsageValues(ctx._finalUsage, incoming);
}

// usage 的最终形态由 normalize.js 的换算函数统一决定，这里只负责把流式特有的
// "分两个事件报告"合并起来：Anthropic 在 message_start 报输入侧（含缓存命中量），
// 在 message_delta 只报 output_tokens。收尾时把两半拼成一份完整的 canonical
// usage，缓存明细才不会在流式路径上丢掉。合并结果同时留在 ctx._finalUsage，
// 供 handler.js 写请求日志时读取。
function resolveUsage(delta, ctx) {
  const merged = mergeUsage(delta, ctx);
  if (merged) ctx._finalUsage = merged;
  return merged;
}

function mergeUsage(delta, ctx) {
  const tail = delta.usage ? normalizeUsageFrom(delta.usage, delta.usage_from) : null;
  return mergeUsageValues(ctx._pendingUsage, tail);
}

// 合并两份 canonical usage：输入侧取先报的那份（后续事件不重复报输入），
// 输出侧取后报的那份（输出是累计推进的），缓存明细取非零的一方。
function mergeUsageValues(head, tail) {
  if (!tail) return head || null;
  if (!head) return tail;
  const input = head.input || tail.input;
  const output = tail.output || head.output;
  return {
    input,
    output,
    total: input + output,
    cache_read: head.cache_read || tail.cache_read || 0,
    cache_write: head.cache_write || tail.cache_write || 0,
  };
}

