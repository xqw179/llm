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
//   // content 是纯文本时为字符串；含图片等非文本块时保持块数组，块形状统一成
//   // { type:'text', text } 和 { type:'image', url } / { type:'image', media_type, data }，
//   // 由各编码侧翻译成目标协议的图片表示，见 normalizeContent / contentToXxx。
//   tools,       // 统一存 OpenAI 函数格式：[{type:'function', function:{name,description?,parameters?}}]
//                // （responses/messages 入口收到自家形状时会先归一成这种，见下方转换函数）
//   tool_choice, // 统一存 OpenAI 枚举/对象：'auto'|'none'|'required'|{type:'function',function:{name}}
//   extra: {},      // canonical 未显式消费的字段，见下方 collectExtra / applyExtra
//   extra_from,     // extra 的来源协议：同协议全量透传，跨协议按目标协议过滤
//
//   // 提示缓存断点（Anthropic cache_control）。content 数组被 flattenContent 压成
//   // 字符串后块级粒度就没了，所以统一提升一级保存：system 级、消息级、单个 tool 级。
//   system_cache_control,        // system 的缓存断点
//   messages[i].cache_control,   // 该消息的缓存断点
//   tools[i].cache_control       // 该 tool 定义的缓存断点（编码给 OpenAI 系时必须剥掉）
// }
//
// canonical 响应形状（非流式）：
// {
//   id, model, content: string,
//   tool_calls: [{ id, name, arguments: string }] | null,  // arguments 是 JSON 编码的字符串
//   finish_reason,
//   usage: { input, output, total, cache_read, cache_write },
//     // input 统一按 OpenAI prompt_tokens 语义存"含缓存命中在内的输入总量"。
//     // Anthropic 的 input_tokens 不含缓存部分，两侧转换显式加减，见 normalizeUsage。
//   raw
// }
//
// 说明：MVP 保证纯文本 + 基础 usage + 工具调用（无参数/结果语义转换，只搬运
// id/name/arguments）在三种协议间等价；图片块做形状翻译（url / base64 双向），
// 其余块类型（音频、文档等）原样透传，不保证跨协议一致。
//
// 重要教训：早期版本这里完全没有解析 tool_calls/function_call/tool_use，导致
// 模型选择调用工具时，网关把响应的 content 解析成空字符串直接返回给客户端，
// 客户端会报“completed response with no content”——这不是网络或鉴权问题，
// 是响应解析漏了工具调用这一种内容类型。三个协议的响应解析函数都必须同时
// 提取文本块和工具调用块，两者互不排斥（模型可能同时说话又调用工具）。

const FALLBACK_TOOL_NAME = 'unknown_tool';
// 编码侧也要用同一个占位名（流式首帧无名时兜底），从一处导出避免两处写死。
export { FALLBACK_TOOL_NAME };

// 工具调用的 name 在三个协议里都是必填非空。客户端回传上一轮工具调用历史时
// 偶尔会把 name 丢成空字符串，而上游对此零容忍：2026-08-27 实测 merge 上游
// 把 Chat 请求转译成 Responses 后报 400 —— "Invalid 'input[4].name': empty
// string"。网关不该把这种已知非法的请求原样转发出去，统一兜底成占位名，
// 让上游至少能回一句"未知工具"而不是整轮请求失败。
export function ensureToolName(name) {
  if (typeof name === 'string' && name.trim() !== '') return name;
  return FALLBACK_TOOL_NAME;
}

// 流式增量专用：name 只出现在一次工具调用的第一帧，后续帧本来就没有这个
// 字段，缺失必须保持缺失（编码侧靠 name != null 判断要不要写 function.name）。
//
// 空串在本层也必须按"缺失"处理，不能兜底成占位名。2026-11-02 实测 xqapi 的
// 流式帧：首帧给真实 name，后续每一帧都带 function.name: ""。若这里把空串
// 兜底成 unknown_tool，编码侧会把它当成新名字逐帧下发，客户端 SDK 聚合时用
// 后到的值覆盖首帧，最终拿到 unknown_tool，工具调用整条失败（Codex/AtomCode
// 报"重复同样的工具调用"死循环、Codex 直接认不出工具）。
//
// 注意：真正的兜底不能在解析层做，否则"上游全程没给过 name"的畸形流会被
// 单条丢弃（handler 组装时按 name 过滤）。名字的兜底统一放在组装/编码出口，
// 见 stream.js 的 resolveStreamToolName 与 handler.js 的 toolCalls 组装处。
export function ensureToolNameDelta(name) {
  if (typeof name !== 'string' || name.trim() === '') return undefined;
  return name;
}

// ---- 未识别字段的透传策略（extra）----
//
// 早期实现用白名单 pick 只挑几个字段进 extra，其余静默丢弃。这是错的：客户端发的
// 字段网关不认识，不等于上游不认识。实测被吞掉的字段里至少两个有实际后果：
//   - prompt_cache_key：新版 OpenAI 模型据此做缓存分区，丢了就失去缓存控制权。
//   - stream_options.include_usage：不带它 OpenAI 流式响应根本不返回 usage，于是
//     缓存命中量、token 数全部观测不到（不是没命中，是没数据）。
// 改成黑名单：canonical 已显式消费的字段不进 extra（否则回编码时会和显式字段
// 打架），其余一律收下。
//
// 透传范围要分同协议 / 跨协议：
//   同协议（chat 入口 -> openai-chat 上游，最常见）：全量透传。两侧说的是同一种
//     协议，网关没有资格判断某个字段"上游不认识"。
//   跨协议（chat 入口 -> anthropic 上游）：只放行语义可移植的字段。把 chat 的
//     stream_options / logprobs / n 原样丢给 Anthropic，严格上游会直接 400，
//     这种"传了反而更糟"的情况必须挡住。
// extra_from 记录来源协议，编码侧比对目标协议决定用哪种策略。

// 各入口协议里 canonical 已显式消费的字段：这些不进 extra
const CONSUMED_KEYS = {
  chat: ['model', 'messages', 'stream', 'max_tokens', 'max_completion_tokens', 'temperature', 'top_p', 'tools', 'tool_choice'],
  responses: ['model', 'input', 'instructions', 'stream', 'max_output_tokens', 'temperature', 'top_p', 'tools', 'tool_choice'],
  messages: ['model', 'messages', 'system', 'stream', 'max_tokens', 'temperature', 'top_p', 'tools', 'tool_choice'],
};

// 跨协议时允许进入目标协议的字段。只列语义确实可移植的——列表之外的在跨协议
// 场景一律丢弃，因为目标协议大概率不认识，发过去是 400 而不是"多给点信息"。
const CROSS_PROTOCOL_ALLOW = {
  chat: ['response_format', 'stop', 'seed', 'n', 'reasoning', 'reasoning_effort', 'metadata', 'store', 'service_tier', 'user'],
  responses: ['reasoning', 'reasoning_effort', 'metadata', 'store', 'include', 'truncation', 'text', 'service_tier', 'user', 'previous_response_id'],
  messages: ['stop_sequences', 'thinking', 'metadata', 'service_tier'],
};

// 语义相同但两家命名不同的字段，跨协议时改名而不是丢弃。
// OpenAI 的 stop（string|string[]）与 Anthropic 的 stop_sequences（string[]）等价。
const CROSS_PROTOCOL_RENAME = {
  messages: { stop: 'stop_sequences' },
  chat: { stop_sequences: 'stop' },
  responses: { stop_sequences: 'stop' },
};

function collectExtra(body, kind) {
  const consumed = new Set(CONSUMED_KEYS[kind]);
  const out = {};
  for (const [k, v] of Object.entries(body || {})) {
    if (consumed.has(k) || v === undefined) continue;
    out[k] = v;
  }
  return out;
}

// 把 canonical.extra 应用到目标协议请求体上。targetKind: chat | responses | messages
function applyExtra(out, c, targetKind) {
  const extra = c.extra;
  if (!extra || typeof extra !== 'object') return;
  if (c.extra_from === targetKind) {
    Object.assign(out, extra); // 同协议：原样全量透传，保持请求体保真
    return;
  }
  const allow = new Set(CROSS_PROTOCOL_ALLOW[targetKind] || []);
  const rename = CROSS_PROTOCOL_RENAME[targetKind] || {};
  for (const [k, v] of Object.entries(extra)) {
    const mapped = rename[k];
    if (mapped) {
      out[mapped] = normalizeStopValue(mapped, v);
      continue;
    }
    if (allow.has(k)) out[k] = v;
  }
}

// stop_sequences 只接受数组，stop 允许字符串或数组：改名时顺带纠正形状
function normalizeStopValue(targetKey, value) {
  if (targetKey === 'stop_sequences' && typeof value === 'string') return [value];
  return value;
}

// ---- 提示缓存断点（cache_control）的提取与还原 ----
//
// 只有 Anthropic 协议有显式的缓存断点：把 { type:'ephemeral' } 挂在 system /
// message content / tool 定义的块上，命中的前缀不重复计费。OpenAI Chat 与
// Responses 是上游自动按前缀缓存，请求体里没有对应字段，因此编码给这两种
// 上游时必须把 cache_control 剥掉——多余的未知字段会被严格上游判成 400。
//
// canonical 里按"消息级"存而不是"块级"：content 数组本来就会被 flattenContent
// 压成一个字符串，块级位置信息已经不可还原，硬留只会给出错误的断点位置。
// 一条消息上有多个块带 cache_control 时取最后一个——Anthropic 的断点语义是
// "缓存到此块为止的全部前缀"，最后一个断点覆盖范围最大，等价于保留它。

// 从 Anthropic 的 content（字符串或块数组）里取出缓存断点
function extractCacheControl(content) {
  if (!Array.isArray(content)) return null;
  let found = null;
  for (const b of content) {
    if (b && typeof b === 'object' && b.cache_control) found = b.cache_control;
  }
  return found;
}

// 把缓存断点挂回 Anthropic 的块数组：断点必须落在最后一个块上，
// 才表示"缓存到这条消息的全部内容为止"
function applyCacheControl(blocks, cacheControl) {
  if (!cacheControl || !Array.isArray(blocks) || blocks.length === 0) return blocks;
  const last = blocks[blocks.length - 1];
  if (last && typeof last === 'object') last.cache_control = cacheControl;
  return blocks;
}

// 消息级断点存在但目标是 Anthropic 时，纯字符串 content 要升级成块数组
// 才挂得住 cache_control
function textContentWithCache(text, cacheControl) {
  if (!cacheControl) return text;
  return [{ type: 'text', text: typeof text === 'string' ? text : String(text ?? ''), cache_control: cacheControl }];
}

function appendSystemContent(current, content) {
  const text = flattenContent(content);
  if (!text.trim()) return current;
  if (typeof current !== 'string' || !current.trim()) return text;
  return `${current}\n\n${text}`;
}

// OpenAI 的 developer 角色是 system 的新名字，语义完全等价。部分上游
// （实测 WorkBuddy / copilot.tencent.com，2026-11-04）不认这个角色名，
// 会直接回 400 "Illegal API invocation from an unapproved channel"。
// 这里在网关入口就归一成 system，不让它到达上游——上游自己的角色转换层
// 反而会把请求改坏。
export function normalizeRole(role) {
  return role === 'developer' ? 'system' : role;
}

export function chatRequestToCanonical(body) {
  const messages = Array.isArray(body.messages) ? body.messages : [];
  let system = null;
  const rest = [];
  for (const m of messages) {
    const role = normalizeRole(m.role);
    if (role === 'system') system = appendSystemContent(system, m.content);
    else if (role === 'tool') rest.push({ role: 'tool', tool_call_id: m.tool_call_id ?? null, content: flattenContent(m.content) });
    else {
      const msg = { role, content: normalizeContent(m.content) };
      if (Array.isArray(m.tool_calls)) {
        msg.tool_calls = m.tool_calls.map((tc) => ({
          id: tc.id,
          name: ensureToolName(tc.function?.name),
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
    extra: collectExtra(body, 'chat'),
    extra_from: 'chat',
  };
}

// ---- 虚拟模型分组的默认思考强度（OpenAI Chat / Responses 专用） ----
//
// 需求边界：默认值只补「客户端没表态」的场合，且只对 OpenAI 系上游生效。
//   * Chat 上游      -> reasoning_effort: 'high'
//   * Responses 上游 -> reasoning: { effort: 'high' }
//   * Anthropic 上游 -> 一律不注入。它没有 effort 这一档，只能猜
//     thinking.budget_tokens；猜错会把一个本来正常的请求变成 400。
//
// 显式值永远优先，三种写法都算显式：
//   chat:      reasoning_effort: 'low'
//   responses: reasoning: { effort: 'low' }   或   reasoning_effort: 'low'
// 显式值不做枚举校验——客户端/上游可能有网关还不认识的档位，网关没资格改它。
// 显式传 'none' 也照旧放行，默认值不能把它盖掉。

// canonical 里是否已经有客户端显式指定的 effort。extra 保存了入口协议里
// canonical 未消费的字段，两种协议的显式写法都会落在那里。
// 空串按「没给」处理：它到上游一定是 400，不属于有意义的显式值。
function explicitReasoningEffort(extra) {
  if (!extra || typeof extra !== 'object') return null;
  const flat = extra.reasoning_effort;
  if (flat != null && !(typeof flat === 'string' && flat.trim() === '')) return flat;
  const reasoning = extra.reasoning;
  if (reasoning && typeof reasoning === 'object' && !Array.isArray(reasoning)
      && reasoning.effort != null && reasoning.effort !== '') {
    return reasoning.effort;
  }
  return null;
}

// 另一个方向：显式值是按「入口协议」的形状给的，跨协议时必须换成目标协议的
// 规范形状，否则严格上游会直接 400（Responses 只认 reasoning.effort，
// Chat 只认 reasoning_effort）。这条规则与默认值无关，对显式请求同样成立。
//   入口 chat 的 reasoning_effort  -> Responses 上游：reasoning.effort
//   入口 Responses 的 reasoning.effort -> Chat 上游：reasoning_effort
function normalizeExplicitReasoningShape(out, c, targetKind) {
  if (c.extra_from === targetKind) return; // 同协议：形状本来就是对的
  const reasoningIsObject = out.reasoning != null
    && typeof out.reasoning === 'object' && !Array.isArray(out.reasoning);
  if (targetKind === 'responses' && out.reasoning_effort != null) {
    // reasoning 已经是对象就只补 effort；已经带了 effort 的以它为准
    // （那是入口协议里更具体的写法），不覆盖。
    if (out.reasoning != null && !reasoningIsObject) return; // 客户端的非对象写法，原样保留
    const next = { ...(out.reasoning || {}) };
    if (next.effort == null) next.effort = out.reasoning_effort;
    out.reasoning = next;
    delete out.reasoning_effort;
    return;
  }
  if (targetKind === 'chat' && reasoningIsObject && out.reasoning.effort != null) {
    // Chat 上游只认扁平字段；reasoning 对象是入口协议的载体，不能一起发出去。
    // 扁平字段已经存在时以它为准（同一条规则：越具体越优先）。
    if (out.reasoning_effort == null) out.reasoning_effort = out.reasoning.effort;
    delete out.reasoning;
  }
}

// 请求侧的 Chat 编码：只在目标 body 里还没有 reasoning_effort 时才补默认。
// applyExtra 在同协议下会把 extra 全量展开（包括客户端的 reasoning_effort），
// 所以这一步必须放在它之后判断，否则会误判"没有显式值"。
function applyChatReasoningEffort(out, c, effort) {
  if (!effort) return;
  if (out.reasoning_effort != null) return; // 显式值已经在 out 里了
  if (explicitReasoningEffort(c.extra) != null) return;
  out.reasoning_effort = effort;
}

// 请求侧的 Responses 编码：默认值必须发成 reasoning: { effort }，这是
// Responses API 的规范形状。已经存在的 reasoning 对象要保留它其它成员
// （summary / generate_summary 等），只补 effort；已经存在的非对象值
// 属于客户端自己的写法，宁可不动也不覆盖成网关的形状。
function applyResponsesReasoningEffort(out, c, effort) {
  if (!effort) return;
  if (out.reasoning_effort != null) return; // 显式走了非规范形状，别覆盖
  if (explicitReasoningEffort(c.extra) != null) return;
  if (out.reasoning != null && (typeof out.reasoning !== 'object' || Array.isArray(out.reasoning))) return;
  out.reasoning = { ...(out.reasoning || {}), effort };
}

export function canonicalToChatRequest(c, { reasoningEffort = null } = {}) {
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
        content: contentToChat(m.content) || null,
        tool_calls: m.tool_calls.map((tc) => ({
          id: tc.id, type: 'function',
          function: { name: ensureToolName(tc.name), arguments: tc.arguments },
        })),
      });
    } else {
      messages.push({ role: m.role, content: contentToChat(m.content) });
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
  if (c.tools) out.tools = canonicalToChatTools(c.tools); // 形状已对齐，只需摘掉 cache_control
  if (c.tool_choice) out.tool_choice = c.tool_choice;
  applyExtra(out, c, 'chat');
  // 跨协议时把显式 effort 换成 Chat 的规范形状（reasoning.effort -> reasoning_effort）。
  normalizeExplicitReasoningShape(out, c, 'chat');
  // 必须放在 applyExtra 之后：同协议下客户端显式的 reasoning_effort 是通过
  // extra 展开进 out 的，先判断就永远看不到显式值是否存在。
  applyChatReasoningEffort(out, c, reasoningEffort);
  return out;
}

export function responsesRequestToCanonical(body) {
  const input = body.input;
  let system = body.instructions == null ? null : flattenContent(body.instructions);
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
          name: ensureToolName(item.name),
          arguments: item.arguments ?? '{}',
        });
        continue;
      }
      if (item?.type === 'function_call_output') {
        messages.push({ role: 'tool', tool_call_id: item.call_id ?? null, content: flattenContent(item.output) });
        continue;
      }
      if (normalizeRole(item.role) === 'system') {
        system = appendSystemContent(system, item.content);
        continue;
      }
      messages.push({ role: normalizeRole(item.role) || 'user', content: normalizeContent(item.content) });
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
    extra: collectExtra(body, 'responses'),
    extra_from: 'responses',
  };
}

export function canonicalToResponsesRequest(c, { reasoningEffort = null } = {}) {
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
      if (m.content) input.push({ role: m.role, content: contentToResponses(m.content) });
      for (const tc of m.tool_calls) {
        input.push({ type: 'function_call', call_id: tc.id, name: ensureToolName(tc.name), arguments: tc.arguments });
      }
    } else {
      input.push({ role: m.role, content: contentToResponses(m.content) });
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
  applyExtra(out, c, 'responses');
  // 跨协议时把显式 effort 换成 Responses 的规范形状（reasoning_effort -> reasoning.effort）。
  normalizeExplicitReasoningShape(out, c, 'responses');
  // 同 chat：显式值可能来自 extra（reasoning 或 reasoning_effort），必须
  // 在 applyExtra 之后判断，并且发成 Responses 规范形状 reasoning.effort。
  applyResponsesReasoningEffort(out, c, reasoningEffort);
  return out;
}

export function messagesRequestToCanonical(body) {
  const messages = [];
  for (const m of body.messages || []) {
    if (m.role === 'assistant') {
      // Anthropic 把工具调用放在 assistant 的 content 数组里（与文本块并列），
      // 这里拆出来：tool_use 块进 canonical 的 tool_calls，其余块（文本/图片）
      // 走 normalizeContent 保留形态
      const blocks = Array.isArray(m.content) ? m.content : [];
      const nonToolBlocks = Array.isArray(m.content)
        ? m.content.filter((b) => b?.type !== 'tool_use')
        : m.content;
      const msg = { role: 'assistant', content: normalizeContent(nonToolBlocks) };
      const cacheControl = extractCacheControl(m.content);
      if (cacheControl) msg.cache_control = cacheControl;
      const toolCalls = blocks.filter((b) => b?.type === 'tool_use').map((b) => ({
        id: b.id,
        name: ensureToolName(b.name),
        arguments: JSON.stringify(b.input ?? {}),
      }));
      if (toolCalls.length > 0) msg.tool_calls = toolCalls;
      messages.push(msg);
    } else if (m.role === 'user' && Array.isArray(m.content)) {
      // user 消息里的 tool_result 块必须还原成独立的 role:'tool' 消息，
      // 否则 OpenAI 系上游无法把结果和它的 tool_call id 对上；穿插的
      // 其余块（文本、图片）按原有顺序攒成一条普通 user 消息
      let pending = [];
      let pendingCache = null;
      const flushPending = () => {
        if (pending.length === 0) return;
        const msg = { role: 'user', content: normalizeContent(pending) };
        if (pendingCache) msg.cache_control = pendingCache;
        messages.push(msg);
        pending = [];
        pendingCache = null;
      };
      for (const b of m.content) {
        if (typeof b === 'string') { pending.push(b); continue; }
        if (b?.type === 'tool_result') {
          flushPending();
          const msg = { role: 'tool', tool_call_id: b.tool_use_id ?? null, content: flattenContent(b.content) };
          if (b.cache_control) msg.cache_control = b.cache_control;
          messages.push(msg);
        } else if (b) {
          pending.push(b); // 图片等非文本块不再被丢弃，交给 normalizeContent 归一
          if (b.cache_control) pendingCache = b.cache_control;
        }
      }
      flushPending();
    } else {
      const msg = { role: m.role, content: normalizeContent(m.content) };
      const cacheControl = extractCacheControl(m.content);
      if (cacheControl) msg.cache_control = cacheControl;
      messages.push(msg);
    }
  }
  return {
    model: body.model,
    stream: !!body.stream,
    max_tokens: body.max_tokens ?? null,
    temperature: body.temperature ?? null,
    top_p: body.top_p ?? null,
    system: body.system ? flattenContent(body.system) : null,
    system_cache_control: extractCacheControl(body.system),
    messages,
    tools: anthropicToolsToCanonical(body.tools),
    tool_choice: anthropicToolChoiceToCanonical(body.tool_choice),
    extra: collectExtra(body, 'messages'),
    extra_from: 'messages',
  };
}

// defaultMaxTokens 是网关侧给 Anthropic 上游的兜底：仅当客户端没有显式给出
// max_tokens 时生效。Anthropic 强制要求该字段，必须给出一个值。可在
// gateway.default_max_tokens 或路由级 default_max_tokens 配置。
//
// reasoningEffort 这个选项在这里被**故意忽略**：Anthropic 没有 reasoning effort
// 这一档，唯一的对应物是 thinking.budget_tokens，而「medium 等于多少 token」
// 没有唯一答案，猜一个值会把原本正常的请求变成 400。所以默认思考强度只对
// OpenAI Chat / Responses 上游生效；Anthropic 侧只有客户端显式给的 thinking
// 能进来（走 extra 的同协议透传），网关永不自行推断 budget。
export function canonicalToMessagesRequest(c, { defaultMaxTokens = 8192 } = {}) {
  const messages = [];
  const systemParts = [];
  if (c.system != null) {
    const initialSystem = flattenContent(c.system);
    if (initialSystem.trim()) systemParts.push(initialSystem);
  }
  for (const m of c.messages) {
    if (normalizeRole(m.role) === 'system') {
      const content = flattenContent(m.content);
      if (content.trim()) systemParts.push(content);
      continue;
    }
    const role = m.role === 'assistant' ? 'assistant' : 'user';
    const hasToolCalls = Array.isArray(m.tool_calls) && m.tool_calls.length > 0;
    if (m.role === 'tool') {
      // OpenAI 的一条 role:'tool' 结果 -> Anthropic 的一个 user 轮 + tool_result 块。
      // 每条结果单独成轮是合法形态（等价于并行工具的多个 tool_result 各自回传）
      const block = { type: 'tool_result', tool_use_id: m.tool_call_id, content: m.content };
      if (m.cache_control) block.cache_control = m.cache_control;
      messages.push({ role: 'user', content: [block] });
    } else if (hasToolCalls) {
      const content = [];
      if (m.content) content.push(...contentToAnthropicBlocks(m.content));
      for (const tc of m.tool_calls) {
        content.push({ type: 'tool_use', id: tc.id, name: tc.name, input: safeParseJSON(tc.arguments) });
      }
      messages.push({ role, content: applyCacheControl(content, m.cache_control) });
    } else if (Array.isArray(m.content)) {
      // 多模态块数组：转成 Anthropic 的块形态，断点落在最后一个块上
      messages.push({ role, content: applyCacheControl(contentToAnthropic(m.content), m.cache_control) });
    } else {
      messages.push({ role, content: textContentWithCache(m.content, m.cache_control) });
    }
  }
  const out = {
    model: c.model,
    messages,
    max_tokens: c.max_tokens ?? defaultMaxTokens, // Anthropic 强制要求该字段
    stream: !!c.stream,
  };
  const system = systemParts.filter(Boolean).join('\n\n');
  if (system) {
    // 带缓存断点的 system 必须升级成块数组形态，断点继续挂在合并后系统提示的末尾。
    out.system = c.system_cache_control
      ? [{ type: 'text', text: system, cache_control: c.system_cache_control }]
      : system;
  }
  if (c.temperature != null) out.temperature = c.temperature;
  if (c.top_p != null) out.top_p = c.top_p;
  const toolChoice = canonicalToAnthropicToolChoice(c.tool_choice);
  if (toolChoice !== undefined) out.tool_choice = toolChoice;
  // Anthropic 没有 tool_choice='none'。仅丢掉该字段仍会让上游看到 tools，
  // 这会继续触发工具选择/严格校验；none 的语义是连 tools 一起不发送。
  if (c.tool_choice !== 'none') {
    const tools = canonicalToAnthropicTools(c.tools);
    if (tools) out.tools = tools;
  }
  applyExtra(out, c, 'messages');
  return out;
}

// ---- 非流式响应 -> canonical ----

export function chatResponseToCanonical(json) {
  const choice = json.choices?.[0] || {};
  const rawToolCalls = choice.message?.tool_calls;
  const toolCalls = Array.isArray(rawToolCalls) && rawToolCalls.length > 0
    ? rawToolCalls.map((tc) => ({
        id: tc.id,
        name: ensureToolName(tc.function?.name),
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
        name: ensureToolName(b.name),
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
        toolCalls.push({ id: item.call_id ?? item.id, name: ensureToolName(item.name), arguments: item.arguments ?? '{}' });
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
      function: { name: ensureToolName(tc.name), arguments: tc.arguments },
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
        finish_reason: c.tool_calls ? 'tool_calls' : (mapFinishReason(c.finish_reason, 'chat') || 'stop'),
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
      content.push({ type: 'tool_use', id: tc.id, name: ensureToolName(tc.name), input: safeParseJSON(tc.arguments) });
    }
  }
  return {
    id: c.id || `msg_${Date.now()}`,
    type: 'message',
    role: 'assistant',
    model: c.model,
    content,
    stop_reason: c.tool_calls ? 'tool_use' : (mapFinishReason(c.finish_reason, 'messages') || 'end_turn'),
    usage: toAnthropicUsage(c.usage),
  };
}

// ---- finish_reason / stop_reason 的协议间归一 ----
//
// 两家枚举的语义对应：OpenAI "stop"（自然结束）<-> Anthropic "end_turn"，
// OpenAI "length"（截断）<-> Anthropic "max_tokens"。工具结束信号
// （tool_calls / tool_use）在各编码处有显式分支，不走这里。目标侧本来
// 就是原生的值（如 messages 收到 end_turn）保持不变，罕见/未知值原样
// 放行交由客户端解释。
const FINISH_TO_CHAT = { end_turn: 'stop', max_tokens: 'length', stop_sequence: 'stop', refusal: 'content_filter' };
const FINISH_TO_MESSAGES = { stop: 'end_turn', length: 'max_tokens', content_filter: 'refusal' };

export function mapFinishReason(reason, targetKind) {
  if (reason == null) return reason;
  if (targetKind === 'chat') return FINISH_TO_CHAT[reason] ?? reason;
  if (targetKind === 'messages') return FINISH_TO_MESSAGES[reason] ?? reason;
  return reason;
}

export function canonicalToResponsesResponse(c) {
  const output = [];
  if (c.content) {
    output.push({ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: c.content }] });
  }
  if (c.tool_calls) {
    for (const tc of c.tool_calls) {
      output.push({ type: 'function_call', call_id: tc.id, name: ensureToolName(tc.name), arguments: tc.arguments });
    }
  }
  return {
    id: c.id || `resp_${Date.now()}`,
    object: 'response',
    model: c.model,
    status: 'completed',
    output_text: c.content,
    output,
    usage: usageToResponsesShape(c.usage),
  };
}

// ---- usage 归一化 ----
//
// 两家对"输入 token 是否含缓存命中部分"的口径相反，这是跨协议换算最容易算错的地方：
//   OpenAI:    prompt_tokens 已经包含缓存命中的 token，命中量另在
//              prompt_tokens_details.cached_tokens 里单独报告（子集关系）。
//   Anthropic: input_tokens 不含缓存部分，cache_read_input_tokens 和
//              cache_creation_input_tokens 与它并列（相加关系）。
// canonical 统一取 OpenAI 口径：input = 含缓存命中在内的输入总量，cache_read /
// cache_write 是其中的明细。这样任一侧的 input 都能直接对上"这轮请求实际读了
// 多少上下文"，换算只在进出 Anthropic 时做一次加减。

// 三处调用点（非流式解码、流式 usage 换算）共用同一套换算，避免"同一个 usage
// 在流式和非流式两条路径上被算成不同的值"。stream.js 直接复用这三个导出。
export function normalizeUsageFrom(usage, from) {
  return normalizeUsage(usage, from);
}

export function usageToOpenAIShape(u) {
  return toOpenAIUsage(u);
}

// Responses 协议自己的 usage 字段名（input_tokens/output_tokens），与 Chat 的
// prompt_tokens/completion_tokens 不同。曾误用 toOpenAIUsage 填 response.completed
// / 非流式 response，字段名对不上导致 Responses 客户端（如 ZCode）读成空对象。
export function usageToResponsesShape(u) {
  if (!u) return undefined;
  const out = { input_tokens: u.input || 0, output_tokens: u.output || 0, total_tokens: u.total ?? (u.input || 0) + (u.output || 0) };
  if (u.cache_read) out.input_tokens_details = { cached_tokens: u.cache_read };
  return out;
}

export function usageToAnthropicShape(u) {
  return toAnthropicUsage(u);
}

function normalizeUsage(usage, from) {
  if (!usage) return { input: 0, output: 0, total: 0, cache_read: 0, cache_write: 0 };
  if (from === 'anthropic') {
    const uncached = usage.input_tokens || 0;
    const cacheRead = usage.cache_read_input_tokens || 0;
    const cacheWrite = usage.cache_creation_input_tokens || 0;
    const input = uncached + cacheRead + cacheWrite;
    const output = usage.output_tokens || 0;
    return { input, output, total: input + output, cache_read: cacheRead, cache_write: cacheWrite };
  }
  const input = usage.prompt_tokens ?? usage.input_tokens ?? 0;
  const output = usage.completion_tokens ?? usage.output_tokens ?? 0;
  return {
    input,
    output,
    total: usage.total_tokens ?? input + output,
    // Responses 用 input_tokens_details，Chat 用 prompt_tokens_details，字段名不同
    cache_read: usage.prompt_tokens_details?.cached_tokens
      ?? usage.input_tokens_details?.cached_tokens
      ?? 0,
    cache_write: 0, // OpenAI 系是自动缓存，不区分写入
  };
}

function toOpenAIUsage(u) {
  if (!u) return undefined;
  const out = { prompt_tokens: u.input, completion_tokens: u.output, total_tokens: u.total };
  if (u.cache_read) out.prompt_tokens_details = { cached_tokens: u.cache_read };
  return out;
}

function toAnthropicUsage(u) {
  if (!u) return undefined;
  const cacheRead = u.cache_read || 0;
  const cacheWrite = u.cache_write || 0;
  // Anthropic 的 input_tokens 只报未命中缓存的部分，要把明细减回去
  const out = {
    input_tokens: Math.max(0, (u.input || 0) - cacheRead - cacheWrite),
    output_tokens: u.output || 0,
  };
  if (cacheRead) out.cache_read_input_tokens = cacheRead;
  if (cacheWrite) out.cache_creation_input_tokens = cacheWrite;
  return out;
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
      return flat; // cache_control 不带出去：Responses 协议没有这个字段
    }
    return stripToolCacheControl(t);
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
    const out = { type: 'function', function: fn };
    if (t.cache_control) out.cache_control = t.cache_control;
    return out;
  });
}

function canonicalToAnthropicTools(tools) {
  if (!Array.isArray(tools) || tools.length === 0) return tools ?? undefined;
  return tools.map((t) => {
    if (typeof t?.function?.name !== 'string') return t;
    const anth = { name: t.function.name };
    if (t.function.description != null) anth.description = t.function.description;
    if (t.function.parameters != null) anth.input_schema = t.function.parameters;
    if (t.cache_control) anth.cache_control = t.cache_control;
    return anth;
  });
}

// OpenAI Chat/Responses 的 tool 定义里没有 cache_control 字段。canonical 为了
// 支持 anthropic -> anthropic 的缓存透传会在 tool 上挂它，编码给 OpenAI 系上游
// 时必须摘掉，否则严格上游会因为未知字段报 400。
function stripToolCacheControl(t) {
  if (!t || typeof t !== 'object' || t.cache_control == null) return t;
  const { cache_control, ...rest } = t;
  return rest;
}

// Chat 目标的 tools 与 canonical 形状本来就一致，只需逐项摘掉 cache_control。
// 没有任何一项带该字段时返回原数组，保持"同协议零拷贝透传"的既有行为。
function canonicalToChatTools(tools) {
  if (!Array.isArray(tools)) return tools;
  if (!tools.some((t) => t && typeof t === 'object' && t.cache_control != null)) return tools;
  return tools.map(stripToolCacheControl);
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

// ---- 多模态 content 的跨协议保真 ----
//
// content 是块数组时不能无脑压平成字符串：image 块里没有 text 字段，压平等于
// 把图片整块删掉，模型收不到图（不只是破坏缓存前缀，是数据丢失）。所以块数组
// 在 canonical 里保持数组形态，各编码侧按目标协议重新表达图片块；只有纯文本
// 数组才折叠成字符串，避免给同协议路径引入不必要的形状变化。
//
// 三家的图片块形状：
//   openai-chat: { type:'image_url', image_url:{ url, detail? } }
//                （url 可以是 https 或 data:image/png;base64,xxx）
//   responses:   { type:'input_image', image_url: url, detail? }
//   anthropic:   { type:'image', source:{ type:'base64', media_type, data } }
//                或 { type:'image', source:{ type:'url', url } }

function isTextBlock(b) {
  if (typeof b === 'string') return true;
  const t = b?.type;
  return t === 'text' || t === 'input_text' || t === 'output_text' || (t == null && typeof b?.text === 'string');
}

function blockText(b) {
  return typeof b === 'string' ? b : (b?.text ?? '');
}

// 把任意协议的 content 归一成 canonical：纯文本 -> 字符串，含非文本块 -> 块数组
function normalizeContent(content) {
  if (content == null) return '';
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return String(content);
  if (content.every(isTextBlock)) return content.map(blockText).join('');
  return content.map(canonicalizeBlock).filter(Boolean);
}

// 各协议的块 -> canonical 块。canonical 用 { type:'text' } 和
// { type:'image', url } / { type:'image', media_type, data } 两种最小表示。
function canonicalizeBlock(b) {
  if (typeof b === 'string') return { type: 'text', text: b };
  if (isTextBlock(b)) return { type: 'text', text: blockText(b) };
  const t = b?.type;
  if (t === 'image_url') {
    const url = typeof b.image_url === 'string' ? b.image_url : b.image_url?.url;
    return imageBlockFromUrl(url, b.image_url?.detail ?? b.detail);
  }
  if (t === 'input_image') {
    return imageBlockFromUrl(typeof b.image_url === 'string' ? b.image_url : b.image_url?.url, b.detail);
  }
  if (t === 'image') {
    const src = b.source || {};
    if (src.type === 'base64' && src.data) {
      return { type: 'image', media_type: src.media_type || 'image/png', data: src.data, detail: b.detail };
    }
    if (src.url) return imageBlockFromUrl(src.url, b.detail);
    return null;
  }
  return b; // 未知块类型原样保留，交给上游解释
}

// data: URL 拆成 media_type + base64，普通 URL 直接留 url。
// Anthropic 只接受 base64 或 url 两种 source，拆开才能两边都表达得出来。
function imageBlockFromUrl(url, detail) {
  if (!url) return null;
  const m = /^data:([^;]+);base64,(.*)$/s.exec(url);
  if (m) return { type: 'image', media_type: m[1], data: m[2], detail };
  return { type: 'image', url, detail };
}

// canonical content -> openai-chat 的 content
function contentToChat(content) {
  if (!Array.isArray(content)) return content;
  return content.map((b) => {
    if (b.type === 'text') return { type: 'text', text: b.text };
    if (b.type === 'image') {
      const url = b.url || `data:${b.media_type};base64,${b.data}`;
      const image_url = b.detail ? { url, detail: b.detail } : { url };
      return { type: 'image_url', image_url };
    }
    return b;
  });
}

// canonical content -> responses 的 content
function contentToResponses(content) {
  if (!Array.isArray(content)) return content;
  return content.map((b) => {
    if (b.type === 'text') return { type: 'input_text', text: b.text };
    if (b.type === 'image') {
      const url = b.url || `data:${b.media_type};base64,${b.data}`;
      const out = { type: 'input_image', image_url: url };
      if (b.detail) out.detail = b.detail;
      return out;
    }
    return b;
  });
}

// canonical content -> anthropic 的 content
function contentToAnthropic(content) {
  if (!Array.isArray(content)) return content;
  return content.map((b) => {
    if (b.type === 'text') return { type: 'text', text: b.text };
    if (b.type === 'image') {
      const source = b.data
        ? { type: 'base64', media_type: b.media_type || 'image/png', data: b.data }
        : { type: 'url', url: b.url };
      return { type: 'image', source };
    }
    return b;
  });
}

// 与 contentToAnthropic 相同，但保证返回块数组：assistant 带工具调用时要把
// 文本/图片块和 tool_use 块拼进同一个数组，纯字符串 content 也得先包成文本块。
function contentToAnthropicBlocks(content) {
  if (Array.isArray(content)) return contentToAnthropic(content);
  return [{ type: 'text', text: typeof content === 'string' ? content : String(content ?? '') }];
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
