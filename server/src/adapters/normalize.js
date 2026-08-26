// 三种入口/上游协议 <-> 内部标准格式（canonical）的互转。
//
// canonical 请求形状：
// {
//   model, stream, max_tokens, temperature, top_p,
//   system: string|null,
//   messages: [{ role: 'user'|'assistant', content: string|array }],
//   tools, tool_choice,          // 原样传递，不做工具协议转换（见 README 限制）
//   extra: {}                    // 未识别字段，尽量透传给上游
// }
//
// canonical 响应形状（非流式）：
// {
//   id, model, content: string,
//   tool_calls: [{ id, name, arguments: string }] | null,  // arguments 是 JSON 编码的字符串
//   finish_reason, usage: {input,output,total}, raw
// }
//
// 说明：MVP 保证纯文本 + 基础 usage + 工具调用（无参数/结果语义转换，只搬运
// id/name/arguments）在三种协议间等价；reasoning/多模态仍按“透传，不保证跨协议
// 一致”处理。
//
// 重要教训：早期版本这里完全没有解析 tool_calls/function_call/tool_use，导致
// 模型选择调用工具时，网关把响应的 content 解析成空字符串直接返回给客户端，
// 客户端会报“completed response with no content”——这不是网络或鉴权问题，
// 是响应解析漏了工具调用这一种内容类型。三个协议的响应解析函数都必须同时
// 提取文本块和工具调用块，两者互不排斥（模型可能同时说话又调用工具）。

export function chatRequestToCanonical(body) {
  const messages = Array.isArray(body.messages) ? body.messages : [];
  let system = null;
  const rest = [];
  for (const m of messages) {
    if (m.role === 'system' && system == null) system = flattenContent(m.content);
    else rest.push({ role: m.role, content: m.content });
  }
  return {
    model: body.model,
    stream: !!body.stream,
    max_tokens: body.max_tokens ?? body.max_completion_tokens ?? null,
    temperature: body.temperature ?? null,
    top_p: body.top_p ?? null,
    system,
    messages: rest,
    tools: body.tools ?? null,
    tool_choice: body.tool_choice ?? null,
    extra: pick(body, ['response_format', 'stop', 'n', 'seed', 'reasoning_effort', 'reasoning']),
  };
}

export function canonicalToChatRequest(c) {
  const messages = [];
  if (c.system) messages.push({ role: 'system', content: c.system });
  for (const m of c.messages) messages.push({ role: m.role, content: m.content });
  const out = {
    model: c.model,
    messages,
    stream: !!c.stream,
  };
  if (c.max_tokens != null) out.max_tokens = c.max_tokens;
  if (c.temperature != null) out.temperature = c.temperature;
  if (c.top_p != null) out.top_p = c.top_p;
  if (c.tools) out.tools = c.tools;
  if (c.tool_choice) out.tool_choice = c.tool_choice;
  Object.assign(out, c.extra || {});
  return out;
}

export function responsesRequestToCanonical(body) {
  const input = body.input;
  let system = body.instructions ?? null;
  const messages = [];
  if (typeof input === 'string') {
    messages.push({ role: 'user', content: input });
  } else if (Array.isArray(input)) {
    for (const item of input) {
      if (item.role === 'system' && system == null) {
        system = flattenContent(item.content);
        continue;
      }
      messages.push({ role: item.role || 'user', content: flattenResponsesContent(item.content) });
    }
  }
  return {
    model: body.model,
    stream: !!body.stream,
    max_tokens: body.max_output_tokens ?? null,
    temperature: body.temperature ?? null,
    top_p: body.top_p ?? null,
    system,
    messages,
    tools: body.tools ?? null,
    tool_choice: body.tool_choice ?? null,
    extra: pick(body, ['response_format', 'store', 'metadata', 'reasoning', 'reasoning_effort']),
  };
}

export function canonicalToResponsesRequest(c) {
  const input = c.messages.map((m) => ({
    role: m.role,
    content: typeof m.content === 'string' ? m.content : flattenContent(m.content),
  }));
  const out = {
    model: c.model,
    input,
    stream: !!c.stream,
  };
  if (c.system) out.instructions = c.system;
  if (c.max_tokens != null) out.max_output_tokens = c.max_tokens;
  if (c.temperature != null) out.temperature = c.temperature;
  if (c.top_p != null) out.top_p = c.top_p;
  if (c.tools) out.tools = c.tools;
  if (c.tool_choice) out.tool_choice = c.tool_choice;
  Object.assign(out, c.extra || {});
  return out;
}

export function messagesRequestToCanonical(body) {
  const messages = (body.messages || []).map((m) => ({
    role: m.role,
    content: flattenContent(m.content),
  }));
  return {
    model: body.model,
    stream: !!body.stream,
    max_tokens: body.max_tokens ?? null,
    temperature: body.temperature ?? null,
    top_p: body.top_p ?? null,
    system: body.system ? flattenContent(body.system) : null,
    messages,
    tools: body.tools ?? null,
    tool_choice: body.tool_choice ?? null,
    extra: pick(body, ['metadata', 'stop_sequences', 'thinking']),
  };
}

export function canonicalToMessagesRequest(c) {
  const out = {
    model: c.model,
    messages: c.messages.map((m) => ({ role: m.role, content: m.content })),
    max_tokens: c.max_tokens ?? 1024, // Anthropic 强制要求该字段
    stream: !!c.stream,
  };
  if (c.system) out.system = c.system;
  if (c.temperature != null) out.temperature = c.temperature;
  if (c.top_p != null) out.top_p = c.top_p;
  if (c.tools) out.tools = c.tools;
  if (c.tool_choice) out.tool_choice = c.tool_choice;
  Object.assign(out, c.extra || {});
  return out;
}

// ---- 非流式响应 -> canonical ----

export function chatResponseToCanonical(json) {
  const choice = json.choices?.[0] || {};
  const rawToolCalls = choice.message?.tool_calls;
  const toolCalls = Array.isArray(rawToolCalls) && rawToolCalls.length > 0
    ? rawToolCalls.map((tc) => ({
        id: tc.id,
        name: tc.function?.name,
        arguments: tc.function?.arguments ?? '{}',
      }))
    : null;
  return {
    id: json.id,
    model: json.model,
    content: choice.message?.content ?? '',
    tool_calls: toolCalls,
    finish_reason: choice.finish_reason ?? null,
    usage: normalizeUsage(json.usage, 'openai'),
    raw: json,
  };
}

export function messagesResponseToCanonical(json) {
  const blocks = json.content || [];
  const text = blocks.filter((b) => b.type === 'text').map((b) => b.text).join('');
  const rawToolUse = blocks.filter((b) => b.type === 'tool_use');
  const toolCalls = rawToolUse.length > 0
    ? rawToolUse.map((b) => ({
        id: b.id,
        name: b.name,
        arguments: JSON.stringify(b.input ?? {}),
      }))
    : null;
  return {
    id: json.id,
    model: json.model,
    content: text,
    tool_calls: toolCalls,
    finish_reason: json.stop_reason ?? null,
    usage: normalizeUsage(json.usage, 'anthropic'),
    raw: json,
  };
}

export function responsesResponseToCanonical(json) {
  // 文本来源二选一：output_text 是上游提供的现成拼接结果，优先用它，避免和
  // 下面从 output 数组里逐块提取的文本重复相加。但 function_call 块必须
  // 无条件扫描 output 数组——它和 output_text 不是互斥关系（模型可能同时
  // 说话又调用工具），漏了任何一边都会导致内容或工具调用被静默丢弃。
  const hasOutputText = typeof json.output_text === 'string';
  let text = hasOutputText ? json.output_text : '';
  const toolCalls = [];
  if (Array.isArray(json.output)) {
    for (const item of json.output) {
      if (item.type === 'function_call') {
        toolCalls.push({ id: item.call_id ?? item.id, name: item.name, arguments: item.arguments ?? '{}' });
        continue;
      }
      if (hasOutputText) continue; // 文本已经从 output_text 拿到，不再重复提取
      for (const c of item.content || []) {
        if (c.type === 'output_text' || c.type === 'text') text += c.text || '';
      }
    }
  }
  return {
    id: json.id,
    model: json.model,
    content: text,
    tool_calls: toolCalls.length > 0 ? toolCalls : null,
    finish_reason: json.status ?? null,
    usage: normalizeUsage(json.usage, 'openai-responses'),
    raw: json,
  };
}

// ---- canonical -> 各协议非流式响应 ----

export function canonicalToChatResponse(c) {
  const message = { role: 'assistant', content: c.content };
  if (c.tool_calls) {
    message.tool_calls = c.tool_calls.map((tc) => ({
      id: tc.id,
      type: 'function',
      function: { name: tc.name, arguments: tc.arguments },
    }));
  }
  return {
    id: c.id || `chatcmpl-${Date.now()}`,
    object: 'chat.completion',
    created: Math.floor(Date.now() / 1000),
    model: c.model,
    choices: [
      {
        index: 0,
        message,
        finish_reason: c.tool_calls ? 'tool_calls' : (c.finish_reason || 'stop'),
      },
    ],
    usage: toOpenAIUsage(c.usage),
  };
}

export function canonicalToMessagesResponse(c) {
  const content = [];
  if (c.content) content.push({ type: 'text', text: c.content });
  if (c.tool_calls) {
    for (const tc of c.tool_calls) {
      content.push({ type: 'tool_use', id: tc.id, name: tc.name, input: safeParseJSON(tc.arguments) });
    }
  }
  return {
    id: c.id || `msg_${Date.now()}`,
    type: 'message',
    role: 'assistant',
    model: c.model,
    content,
    stop_reason: c.tool_calls ? 'tool_use' : (c.finish_reason || 'end_turn'),
    usage: toAnthropicUsage(c.usage),
  };
}

export function canonicalToResponsesResponse(c) {
  const output = [];
  if (c.content) {
    output.push({ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: c.content }] });
  }
  if (c.tool_calls) {
    for (const tc of c.tool_calls) {
      output.push({ type: 'function_call', call_id: tc.id, name: tc.name, arguments: tc.arguments });
    }
  }
  return {
    id: c.id || `resp_${Date.now()}`,
    object: 'response',
    model: c.model,
    status: 'completed',
    output_text: c.content,
    output,
    usage: toOpenAIUsage(c.usage),
  };
}

// ---- usage 归一化 ----

function normalizeUsage(usage, from) {
  if (!usage) return { input: 0, output: 0, total: 0 };
  if (from === 'anthropic') {
    return {
      input: usage.input_tokens || 0,
      output: usage.output_tokens || 0,
      total: (usage.input_tokens || 0) + (usage.output_tokens || 0),
    };
  }
  return {
    input: usage.prompt_tokens ?? usage.input_tokens ?? 0,
    output: usage.completion_tokens ?? usage.output_tokens ?? 0,
    total: usage.total_tokens ?? 0,
  };
}

function toOpenAIUsage(u) {
  if (!u) return undefined;
  return { prompt_tokens: u.input, completion_tokens: u.output, total_tokens: u.total };
}

function toAnthropicUsage(u) {
  if (!u) return undefined;
  return { input_tokens: u.input, output_tokens: u.output };
}

// ---- 小工具 ----

function flattenContent(content) {
  if (content == null) return '';
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((b) => (typeof b === 'string' ? b : b.text || b.content || ''))
      .join('');
  }
  return String(content);
}

function flattenResponsesContent(content) {
  if (content == null) return '';
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((b) => (typeof b === 'string' ? b : b.text || ''))
      .join('');
  }
  return String(content);
}

function pick(obj, keys) {
  const out = {};
  for (const k of keys) if (obj[k] !== undefined) out[k] = obj[k];
  return out;
}

// canonical 里的 tool_calls.arguments 统一存成 JSON 字符串（OpenAI 原生就是
// 字符串）；Anthropic 的 tool_use.input 要的是对象，这里做一次安全转换，
// 解析失败时退化为空对象而不是让整个响应报错。
function safeParseJSON(s) {
  try {
    return JSON.parse(s);
  } catch {
    return {};
  }
}
