// 流式增量的协议互转：把任意上游的 SSE data 帧解析成 canonical delta，
// 再按客户端期望的协议重新编码成对应的 SSE data 帧。
//
// canonical delta 形状：
// - { type: 'text', text }
// - { type: 'tool_call_delta', index, id?, name?, arguments_delta? }
//   —— id/name 只出现在该 index 第一次出现时（工具调用刚开始，
//      此时 arguments_delta 为空字符串）；之后同一 index 的增量只带
//      arguments_delta（分段的 JSON 参数字符串，客户端侧拼接后才是完整参数）。
// - { type: 'tool_call_stop', index }
//   —— 该 index 对应的工具调用参数已经完整，可以收尾。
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
  ensureToolNameDelta, mapFinishReason,
  normalizeUsageFrom, usageToOpenAIShape, usageToAnthropicShape,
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

  // OpenAI 每个 chunk 的 delta.tool_calls 实际上总是单元素数组（每次只推进
  // 一个工具调用的一小步）；即使理论上可能出现多元素，这里只取第一个，
  // 多余的会被丢弃——这是已知的简化，真实 API 观察到的行为都是单元素。
  if (Array.isArray(delta.tool_calls) && delta.tool_calls.length > 0) {
    const tc = delta.tool_calls[0];
    return {
      type: 'tool_call_delta',
      index: tc.index ?? 0,
      id: tc.id,
      name: ensureToolNameDelta(tc.function?.name),
      arguments_delta: tc.function?.arguments,
      raw: json,
    };
  }

  const text = delta.content ?? '';
  const kind = text ? 'text' : finish ? 'finish' : 'noop';
  // OpenAI 在 stream_options.include_usage 下会在 finish 帧之后单独发一帧
  // { choices: [], usage: {...} }。它没有 choices[0]，按上面的判断会落进 noop
  // 被 handler 直接 continue 掉 —— 于是流式路径的 token 数和缓存命中量全丢，
  // 而这正是我们特意透传 stream_options 想拿到的东西。带 usage 的 noop 帧要
  // 改判成 'usage' 事件走 stashUsage 暂存。
  if (kind === 'noop' && json.usage) {
    return { type: 'usage', usage: json.usage, usage_from: 'openai', model: json.model, id: json.id, raw: json };
  }
  return {
    type: kind,
    text,
    finish_reason: finish,
    usage: json.usage || null,
    usage_from: 'openai',
    model: json.model,
    id: json.id,
    raw: json,
  };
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
    case 'response.output_item.done':
      if (json.item?.type === 'function_call') {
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

export function encodeAsChatChunk(delta, ctx) {
  if (delta.type === 'done') return '[DONE]';

  if (delta.type === 'tool_call_delta') {
    const toolCall = { index: delta.index };
    if (delta.id) {
      toolCall.id = delta.id;
      toolCall.type = 'function';
    }
    if (delta.name != null || delta.arguments_delta != null) {
      toolCall.function = {};
      if (delta.name != null) toolCall.function.name = delta.name;
      if (delta.arguments_delta != null) toolCall.function.arguments = delta.arguments_delta;
    }
    return JSON.stringify({
      id: ctx.id,
      object: 'chat.completion.chunk',
      created: ctx.created,
      model: ctx.model,
      choices: [{ index: 0, delta: { tool_calls: [toolCall] }, finish_reason: null }],
    });
  }
  if (delta.type === 'tool_call_stop') return null; // OpenAI Chat 协议不需要单独的“工具块结束”事件

  const payload = {
    id: ctx.id,
    object: 'chat.completion.chunk',
    created: ctx.created,
    model: ctx.model,
    choices: [
      {
        index: 0,
        delta: delta.type === 'text' ? { content: delta.text } : {},
        finish_reason: delta.type === 'finish' ? normalizeFinishReason(delta.finish_reason, 'chat') || 'stop' : null,
      },
    ],
  };
  const usage = resolveUsage(delta, ctx);
  if (usage) payload.usage = usageToOpenAIShape(usage);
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

  // 文本块用固定的 block index 0（工具块从 1 开始分配，见 newStreamContext）
  const ensureTextBlockOpen = () => {
    if (ctx._anthropicTextBlockOpen) return;
    ctx._anthropicTextBlockOpen = true;
    out.push({
      event: 'content_block_start',
      data: JSON.stringify({
        type: 'content_block_start',
        index: 0,
        content_block: { type: 'text', text: '' },
      }),
    });
  };

  const closeTextBlock = () => {
    if (!ctx._anthropicTextBlockOpen) return;
    ctx._anthropicTextBlockOpen = false;
    out.push({ event: 'content_block_stop', data: JSON.stringify({ type: 'content_block_stop', index: 0 }) });
  };

  // 收尾前把还开着的工具块也关掉，避免留下没有 stop 的块
  const closeOpenToolBlocks = () => {
    for (const [srcIndex, blockIndex] of ctx._anthropicBlockMap) {
      if (ctx._anthropicClosedBlocks.has(srcIndex)) continue;
      ctx._anthropicClosedBlocks.add(srcIndex);
      out.push({ event: 'content_block_stop', data: JSON.stringify({ type: 'content_block_stop', index: blockIndex }) });
    }
  };

  if (delta.type === 'tool_call_delta') {
    ensureMessageStart();
    const isFirstSeen = !ctx._anthropicBlockMap.has(delta.index);
    if (isFirstSeen) {
      closeTextBlock(); // 工具块开始前先收掉文本块，块不能交错
      const blockIndex = ctx._anthropicNextBlockIndex++;
      ctx._anthropicBlockMap.set(delta.index, blockIndex);
      out.push({
        event: 'content_block_start',
        data: JSON.stringify({
          type: 'content_block_start',
          index: blockIndex,
          content_block: { type: 'tool_use', id: delta.id, name: delta.name, input: {} },
        }),
      });
      // OpenAI Chat 上游的第一个工具帧同时带 id/name 和第一段 arguments，
      // 只发 content_block_start 会把这段参数丢掉，客户端拼出来的 JSON 少开头。
      // Anthropic/Responses 上游的首帧 arguments 是空串，这里天然跳过。
      if (delta.arguments_delta) {
        out.push({
          event: 'content_block_delta',
          data: JSON.stringify({
            type: 'content_block_delta',
            index: blockIndex,
            delta: { type: 'input_json_delta', partial_json: delta.arguments_delta },
          }),
        });
      }
      return out;
    }
    const blockIndex = ctx._anthropicBlockMap.get(delta.index);
    out.push({
      event: 'content_block_delta',
      data: JSON.stringify({
        type: 'content_block_delta',
        index: blockIndex,
        delta: { type: 'input_json_delta', partial_json: delta.arguments_delta || '' },
      }),
    });
    return out;
  }

  if (delta.type === 'tool_call_stop') {
    if (!ctx._anthropicBlockMap.has(delta.index)) return null; // 不是工具块的收尾（比如文本块），忽略
    if (ctx._anthropicClosedBlocks.has(delta.index)) return null; // 已经关过，不重复发
    ctx._anthropicClosedBlocks.add(delta.index);
    const blockIndex = ctx._anthropicBlockMap.get(delta.index);
    out.push({ event: 'content_block_stop', data: JSON.stringify({ type: 'content_block_stop', index: blockIndex }) });
    return out;
  }

  if (delta.type === 'text') {
    ensureMessageStart();
    ensureTextBlockOpen();
    out.push({
      event: 'content_block_delta',
      data: JSON.stringify({
        type: 'content_block_delta',
        index: 0,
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
        delta: { stop_reason: normalizeFinishReason(delta.finish_reason, 'messages') || 'end_turn' },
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

export function encodeAsResponsesEvent(delta, ctx) {
  if (delta.type === 'tool_call_delta') {
    const isFirstSeen = !ctx._responsesToolStarted.has(delta.index);
    if (isFirstSeen) {
      ctx._responsesToolStarted.set(delta.index, { id: delta.id, name: delta.name });
      ctx._responsesArgsAccum.set(delta.index, '');
      return {
        event: 'response.output_item.added',
        data: JSON.stringify({
          type: 'response.output_item.added',
          output_index: delta.index,
          item: { type: 'function_call', call_id: delta.id, name: delta.name },
        }),
      };
    }
    const prev = ctx._responsesArgsAccum.get(delta.index) || '';
    ctx._responsesArgsAccum.set(delta.index, prev + (delta.arguments_delta || ''));
    return {
      event: 'response.function_call_arguments.delta',
      data: JSON.stringify({
        type: 'response.function_call_arguments.delta',
        output_index: delta.index,
        delta: delta.arguments_delta || '',
      }),
    };
  }
  if (delta.type === 'tool_call_stop') {
    if (!ctx._responsesToolStarted.has(delta.index)) return null;
    const fullArgs = ctx._responsesArgsAccum.get(delta.index) || '';
    return {
      event: 'response.function_call_arguments.done',
      data: JSON.stringify({ type: 'response.function_call_arguments.done', output_index: delta.index, arguments: fullArgs }),
    };
  }

  if (delta.type === 'text') {
    return {
      event: 'response.output_text.delta',
      data: JSON.stringify({ type: 'response.output_text.delta', delta: delta.text }),
    };
  }
  if (delta.type === 'finish') {
    return {
      event: 'response.completed',
      data: JSON.stringify({
        type: 'response.completed',
        response: {
          id: ctx.id,
          model: ctx.model,
          usage: usageToOpenAIShape(resolveUsage(delta, ctx)),
          status: 'completed',
        },
      }),
    };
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
    _anthropicNextBlockIndex: 1,
    // Anthropic 事件序列的合法性状态：message_start 只能发一次，文本块要
    // 配对 start/stop，工具块不能重复 stop。
    _anthropicMessageStarted: false,
    _anthropicTextBlockOpen: false,
    _anthropicClosedBlocks: new Set(),
    // Responses 目标：记录每个 index 是否已发过 output_item.added，
    // 以及累积的 arguments 字符串，用于 stop 时补发完整参数。
    _responsesToolStarted: new Map(),
    _responsesArgsAccum: new Map(),
    // 上游在流中途（Anthropic 的 message_start）先报过一次的 usage，
    // 等收尾事件到达时与之合并，见 resolveUsage。
    _pendingUsage: null,
    // 合并后的最终 usage，供请求日志读取缓存命中量。
    _finalUsage: null,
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

