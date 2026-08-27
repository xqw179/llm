// 三种入口/上游协议 <-> 内部标准格式（canonical）的互转。
//
// canonical 请求形状：
// {
//   model, stream, max_tokens, temperature, top_p,
//   system: string|null,
//   messages: [
//     { role: 'user'|'assistant', content: string|array },
//     { role: 'assistant', content, tool_calls: [{id, name, arguments}] },  // 工具调用历史
//     { role: 'tool', tool_call_id, content },                             // 工具执行结果回传
//   ],
//   tools,       // 统一存 OpenAI 函数格式：[{type:'function', function:{name,description?,parameters?}}]
//                // （responses/messages 入口收到自家形状时会先归一成这种，见下方转换函数）
//   tool_choice, // 统一存 OpenAI 枚举/对象：'auto'|'none'|'required'|{type:'function',function:{name}}
//   extra: {}    // 未识别字段，尽量透传给上游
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
    else if (m.role === 'tool') rest.push({ role: 'tool', tool_call_id: m.tool_call_id ?? null, content: flattenContent(m.content) });
    else {
      const msg = { role: m.role, content: m.content };
      if (Array.isArray(m.tool_calls)) {
        msg.tool_calls = m.tool_calls.map((tc) => ({
          id: tc.id,
          name: tc.function?.name,
          arguments: tc.function?.arguments ?? '{}',
        }));
      }
      rest.push(msg);
    }
  }
  return {
    model: body.model,
    stream: !!body.stream,
    max_tokens: body.max_tokens ?? body.max_completion_tokens ?? null,
    temperature: body.temperature ?? null,
    top_p: body.top_p ?? null,
    system,
    messages: rest,
    tools: normalizeOpenAITools(body.tools),
    tool_choice: body.tool_choice ?? null,
    extra: pick(body, ['response_format', 'stop', 'n', 'seed', 'reasoning_effort', 'reasoning']),
  };
}

export function canonicalToChatRequest(c) {
  const messages = [];
  if (c.system) messages.push({ role: 'system', content: c.system });
  for (const m of c.messages) {
    const hasToolCalls = Array.isArray(m.tool_calls) && m.tool_calls.length > 0;
    if (m.role === 'tool') {
      messages.push({ role: 'tool', tool_call_id: m.tool_call_id, content: m.content });
    } else if (hasToolCalls) {
      // 模型带了工具调用时 OpenAI 约定 content 用 null（而非 ''），部分上游会校验
      messages.push({
        role: m.role,
        content: m.content || null,
        tool_calls: m.tool_calls.map((tc) => ({
          id: tc.id, type: 'function',
          function: { name: tc.name, arguments: tc.arguments },
        })),
      });
    } else {
      messages.push({ role: m.role, content: m.content });
    }
  }
  const out = {
    model: c.model,
    messages,
    stream: !!c.stream,
  };
  if (c.max_tokens != null) out.max_tokens = c.max_tokens;
  if (c.temperature != null) out.temperature = c.temperature;
  if (c.top_p != null) out.top_p = c.top_p;
  if (c.tools) out.tools = c.tools; // 已是目标格式，无需转换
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
      // 工具调用相关 item：function_call 归一到 assistant.tool_calls（多个连续
      // function_call 合并进同一条 assistant 消息，与 chat 协议的形状对齐），
      // function_call_output 归一成 role:'tool' 消息
      if (item?.type === 'function_call') {
        pushAssistantToolCall(messages, {
          id: item.call_id ?? item.id,
          name: item.name,
          arguments: item.arguments ?? '{}',
        });
        continue;
      }
      if (item?.type === 'function_call_output') {
        messages.push({ role: 'tool', tool_call_id: item.call_id ?? null, content: flattenContent(item.output) });
        continue;
      }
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
    tools: responsesToolsToCanonical(body.tools),
    tool_choice: normalizeToolChoiceIn(body.tool_choice),
    extra: pick(body, ['response_format', 'store', 'metadata', 'reasoning', 'reasoning_effort']),
  };
}

export function canonicalToResponsesRequest(c) {
  const input = [];
  for (const m of c.messages) {
    const hasToolCalls = Array.isArray(m.tool_calls) && m.tool_calls.length > 0;
    if (m.role === 'tool') {
      // output 字段在 Responses API 里要求是字符串
      input.push({
        type: 'function_call_output',
        call_id: m.tool_call_id,
        output: typeof m.content === 'string' ? m.content : String(m.content ?? ''),
      });
    } else if (hasToolCalls) {
      if (m.content) input.push({ role: m.role, content: String(m.content) });
      for (const tc of m.tool_calls) {
        input.push({ type: 'function_call', call_id: tc.id, name: tc.name, arguments: tc.arguments });
      }
    } else {
      input.push({
        role: m.role,
        content: typeof m.content === 'string' ? m.content : flattenContent(m.content),
      });
    }
  }
  const out = {
    model: c.model,
    input,
    stream: !!c.stream,
  };
  if (c.system) out.instructions = c.system;
  if (c.max_tokens != null) out.max_output_tokens = c.max_tokens;
  if (c.temperature != null) out.temperature = c.temperature;
  if (c.top_p != null) out.top_p = c.top_p;
  const tools = canonicalToResponsesTools(c.tools);
  if (tools) out.tools = tools;
  if (c.tool_choice) out.tool_choice = c.tool_choice; // 枚举/嵌套形状两协议一致
  Object.assign(out, c.extra || {});
  return out;
}

export function messagesRequestToCanonical(body) {
  const messages = [];
  for (const m of body.messages || []) {
    if (m.role === 'assistant') {
      // Anthropic 把工具调用放在 assistant 的 content 数组里（与文本块并列），
      // 这里拆出来：文本进 content，tool_use 块进 canonical 的 tool_calls
      const blocks = Array.isArray(m.content) ? m.content : [];
      const msg = { role: 'assistant', content: flattenContent(m.content) };
      const toolCalls = blocks.filter((b) => b?.type === 'tool_use').map((b) => ({
        id: b.id,
        name: b.name,
        arguments: JSON.stringify(b.input ?? {}),
      }));
      if (toolCalls.length > 0) msg.tool_calls = toolCalls;
      messages.push(msg);
    } else if (m.role === 'user' && Array.isArray(m.content)) {
      // user 消息里的 tool_result 块必须还原成独立的 role:'tool' 消息，
      // 否则 OpenAI 系上游无法把结果和它的 tool_call id 对上；穿插的
      // 文本块保持原有顺序合并成普通 user 文本
      let pendingText = '';
      const flushText = () => {
        if (pendingText) {
          messages.push({ role: 'user', content: pendingText });
          pendingText = '';
        }
      };
      for (const b of m.content) {
        if (typeof b === 'string') { pendingText += b; continue; }
        if (b?.type === 'tool_result') {
          flushText();
          messages.push({ role: 'tool', tool_call_id: b.tool_use_id ?? null, content: flattenContent(b.content) });
        } else if (b && typeof b.text === 'string') {
          pendingText += b.text; // 其余块类型（image 等）MVP 阶段忽略，行为同旧版
        }
      }
      flushText();
    } else {
      messages.push({ role: m.role, content: flattenContent(m.content) });
    }
  }
  return {
    model: body.model,
    stream: !!body.stream,
    max_tokens: body.max_tokens ?? null,
    temperature: body.temperature ?? null,
    top_p: body.top_p ?? null,
    system: body.system ? flattenContent(body.system) : null,
    messages,
    tools: anthropicToolsToCanonical(body.tools),
    tool_choice: anthropicToolChoiceToCanonical(body.tool_choice),
    extra: pick(body, ['metadata', 'stop_sequences', 'thinking']),
  };
}

export function canonicalToMessagesRequest(c) {
  const messages = [];
  for (const m of c.messages) {
    const hasToolCalls = Array.isArray(m.tool_calls) && m.tool_calls.length > 0;
    if (m.role === 'tool') {
      // OpenAI 的一条 role:'tool' 结果 -> Anthropic 的一个 user 轮 + tool_result 块。
      // 每条结果单独成轮是合法形态（等价于并行工具的多个 tool_result 各自回传）
      messages.push({
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: m.tool_call_id, content: m.content }],
      });
    } else if (hasToolCalls) {
      const content = [];
      if (m.content) content.push({ type: 'text', text: m.content });
      for (const tc of m.tool_calls) {
        content.push({ type: 'tool_use', id: tc.id, name: tc.name, input: safeParseJSON(tc.arguments) });
      }
      messages.push({ role: m.role, content });
    } else {
      messages.push({ role: m.role, content: m.content });
    }
  }
  const out = {
    model: c.model,
    messages,
    max_tokens: c.max_tokens ?? 1024, // Anthropic 强制要求该字段
    stream: !!c.stream,
  };
  if (c.system) out.system = c.system;
  if (c.temperature != null) out.temperature = c.temperature;
  if (c.top_p != null) out.top_p = c.top_p;
  const tools = canonicalToAnthropicTools(c.tools);
  if (tools) out.tools = tools;
  const toolChoice = canonicalToAnthropicToolChoice(c.tool_choice);
  if (toolChoice !== undefined) out.tool_choice = toolChoice;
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

// ---- 工具定义 / tool_choice 的协议间归一 ----
//
// canonical 统一存 OpenAI 函数格式（nested），因为同协议场景（openai 入口 ->
// openai 上游，最常见）可以零成本恒等透传；其余组合由入口解析/上游编码两侧
// 各自转换。三种原始形状：
//   openai-chat:  {type:'function', function:{name, description?, parameters?}}
//   responses:    {type:'function', name, description?, parameters?}（扁平）
//   anthropic:    {name, description?, input_schema}

function normalizeOpenAITools(tools) {
  if (!Array.isArray(tools)) return tools ?? null;
  return tools.map((t) => {
    // 已是嵌套形状则原样；Responses 扁平形状包一层
    if (t?.type === 'function' && t.function && typeof t.function === 'object') return t;
    if (t?.type === 'function' && typeof t.name === 'string') {
      const fn = { name: t.name };
      if (t.description != null) fn.description = t.description;
      if (t.parameters != null) fn.parameters = t.parameters;
      return { type: 'function', function: fn };
    }
    return t; // 未知形状原样保留（与旧版透传行为一致）
  });
}

function responsesToolsToCanonical(tools) {
  return normalizeOpenAITools(tools); // 同一套识别规则
}

function canonicalToResponsesTools(tools) {
  if (!Array.isArray(tools) || tools.length === 0) return tools ?? undefined;
  const out = tools.map((t) => {
    if (typeof t?.function?.name === 'string') {
      const flat = { type: 'function', name: t.function.name };
      if (t.function.description != null) flat.description = t.function.description;
      if (t.function.parameters != null) flat.parameters = t.function.parameters;
      return flat;
    }
    return t;
  });
  return out;
}

function anthropicToolsToCanonical(tools) {
  if (!Array.isArray(tools)) return tools ?? null; // 非 Anthropic 形状原样放行
  return tools.map((t) => {
    if (typeof t?.name !== 'string' || t.type === 'function') return t; // 已是/疑似 openai 形状则不动
    const fn = { name: t.name };
    if (t.description != null) fn.description = t.description;
    if (t.input_schema != null) fn.parameters = t.input_schema;
    return { type: 'function', function: fn };
  });
}

function canonicalToAnthropicTools(tools) {
  if (!Array.isArray(tools) || tools.length === 0) return tools ?? undefined;
  return tools.map((t) => {
    if (typeof t?.function?.name !== 'string') return t;
    const anth = { name: t.function.name };
    if (t.function.description != null) anth.description = t.function.description;
    if (t.function.parameters != null) anth.input_schema = t.function.parameters;
    return anth;
  });
}

// tool_choice：canonical 统一存 OpenAI 枚举。Anthropic 与 OpenAI 的语义对齐：
// auto<->auto、any<->required、tool(name)<->function({name})。
// 'none' 在 Anthropic 没有对应语义（不定义 tools 即是 none），不转发。

function anthropicToolChoiceToCanonical(tc) {
  if (!tc || typeof tc !== 'object') return tc ?? null;
  if (tc.type === 'auto') return 'auto';
  if (tc.type === 'any') return 'required';
  if (tc.type === 'tool' && typeof tc.name === 'string') {
    return { type: 'function', function: { name: tc.name } };
  }
  return tc; // 其他形状原样
}

function canonicalToAnthropicToolChoice(tc) {
  if (tc == null) return undefined;
  if (tc === 'none') return undefined; // Anthropic 无此语义：丢掉，靠不发 tools 达成近似效果有限，见 README 限制
  if (tc === 'auto') return { type: 'auto' };
  if (tc === 'required') return { type: 'any' };
  if (typeof tc?.function?.name === 'string') return { type: 'tool', name: tc.function.name };
  return tc;
}

function normalizeToolChoiceIn(tc) {
  return tc ?? null; // Responses 与 OpenAI Chat 的 tool_choice 形状一致
}

// Responses 把一次工具调用表示成独立的 function_call item；归一时如果上一条
// canonical 消息就是 assistant 且其后没有插入其他角色消息，就合并进它的
// tool_calls，避免把一个模型回合拆成多条 assistant 消息。
function pushAssistantToolCall(messages, toolCall) {
  const last = messages[messages.length - 1];
  if (last && last.role === 'assistant' && Array.isArray(last.tool_calls)) {
    last.tool_calls.push(toolCall);
    return;
  }
  messages.push({ role: 'assistant', content: '', tool_calls: [toolCall] });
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
