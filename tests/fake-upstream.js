// 测试用假上游：模拟 openai-chat / openai-responses / anthropic-messages 三种协议，
// 并可通过环境变量控制某个 provider 的行为（success / 403 / cloudflare / 500 / slow）。
import express from 'express';

// 记录每个 provider 实际收到的最后一次请求体，供测试断言"网关确实把某个
// 字段（如 reasoning_effort / thinking）转发到了上游"，而不仅仅是转换函数
// 单元测试层面看起来正确。
export const lastReceivedRequests = { chat: null, chatHeaders: null, responses: null, messages: null, models: null };

export function startFakeUpstream(port) {
  const app = express();
  app.use(express.json());

  function behaviorFor(req) {
    return req.headers['x-fake-behavior'] || 'ok';
  }

  app.post('/chat/completions', async (req, res) => {
    lastReceivedRequests.chat = req.body;
    // 记录鉴权头供断言“api_key 为空的 provider 是否真的不带 Authorization”
    lastReceivedRequests.chatHeaders = { authorization: req.headers['authorization'] ?? null };
    const behavior = behaviorFor(req);
    if (await maybeFail(res, behavior)) return;
    // 故意不遵守 stream 参数：中转站常见行为，用来验证网关的错配补偿
    if (behavior === 'ignore-stream-json') {
      // 客户端要流式，这里偏偏回完整 JSON
      return res.json({
        id: 'fake-chat-mismatch',
        model: req.body.model,
        choices: [{ index: 0, message: { role: 'assistant', content: 'JSON 而非流' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 7, completion_tokens: 5, total_tokens: 12 },
      });
    }
    if (behavior === 'always-stream') {
      // 客户端要非流式，这里偏偏回 SSE
      return streamChat(res, { ...req.body, stream: true, __fakeBehavior: 'ok' });
    }
    if (req.body.stream) return streamChat(res, { ...req.body, __fakeBehavior: behavior });
    if (behavior === 'tool-call') {
      return res.json({
        id: 'fake-chat-tool-1',
        model: req.body.model,
        choices: [{
          index: 0,
          message: {
            role: 'assistant',
            content: null,
            tool_calls: [{ id: 'call_abc123', type: 'function', function: { name: 'get_time', arguments: '{"tz":"UTC"}' } }],
          },
          finish_reason: 'tool_calls',
        }],
        usage: { prompt_tokens: 20, completion_tokens: 8, total_tokens: 28 },
      });
    }
    res.json({
      id: 'fake-chat-1',
      model: req.body.model,
      choices: [{ index: 0, message: { role: 'assistant', content: `echo:${lastUserText(req.body.messages)}` }, finish_reason: 'stop' }],
      usage: behavior === 'cache-hit'
        // OpenAI 口径：prompt_tokens 已含缓存命中的 token，明细是它的子集
        ? { prompt_tokens: 126, completion_tokens: 4, total_tokens: 130, prompt_tokens_details: { cached_tokens: 100 } }
        : { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 },
    });
  });

  app.post('/responses', async (req, res) => {
    lastReceivedRequests.responses = req.body;
    const behavior = behaviorFor(req);
    if (await maybeFail(res, behavior)) return;
    if (req.body.stream) return streamResponses(res, { ...req.body, __fakeBehavior: behavior });
    if (behavior === 'tool-call') {
      return res.json({
        id: 'fake-resp-tool-1',
        model: req.body.model,
        status: 'completed',
        output: [{ type: 'function_call', call_id: 'call_xyz789', name: 'get_time', arguments: '{"tz":"UTC"}' }],
        usage: { prompt_tokens: 18, completion_tokens: 7, total_tokens: 25 },
      });
    }
    const text = typeof req.body.input === 'string' ? req.body.input : lastUserText(req.body.input || []);
    res.json({
      id: 'fake-resp-1',
      model: req.body.model,
      status: 'completed',
      output_text: `echo:${text}`,
      output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: `echo:${text}` }] }],
      usage: { prompt_tokens: 8, completion_tokens: 3, total_tokens: 11 },
    });
  });

  app.post('/v1/messages', async (req, res) => {
    lastReceivedRequests.messages = req.body;
    const behavior = behaviorFor(req);
    if (await maybeFail(res, behavior)) return;
    if (req.body.stream) return streamMessages(res, { ...req.body, __fakeBehavior: behavior });
    if (behavior === 'tool-call') {
      return res.json({
        id: 'fake-msg-tool-1',
        type: 'message',
        role: 'assistant',
        model: req.body.model,
        content: [{ type: 'tool_use', id: 'toolu_abc', name: 'get_time', input: { tz: 'UTC' } }],
        stop_reason: 'tool_use',
        usage: { input_tokens: 15, output_tokens: 5 },
      });
    }
    res.json({
      id: 'fake-msg-1',
      type: 'message',
      role: 'assistant',
      model: req.body.model,
      content: [{ type: 'text', text: `echo:${lastUserText(req.body.messages)}` }],
      stop_reason: 'end_turn',
      usage: behavior === 'cache-hit'
        // Anthropic 口径：input_tokens 不含缓存部分，缓存明细与它并列相加
        ? { input_tokens: 6, output_tokens: 2, cache_read_input_tokens: 100, cache_creation_input_tokens: 20 }
        : { input_tokens: 6, output_tokens: 2 },
    });
  });

  // 模型列表接口：openai 系 base 以 /v1 结尾拼 /models，anthropic 系直接拼
  // /v1/models，两者都落在这里。记录鉴权头供测试断言"用了哪把 key"。
  app.get('/v1/models', (req, res) => {
    lastReceivedRequests.models = {
      authorization: req.headers['authorization'] || null,
      x_api_key: req.headers['x-api-key'] || null,
    };
    res.json({ data: [{ id: 'model-zeta' }, { id: 'model-alpha' }, { id: 'model-mid' }] });
  });

  return new Promise((resolve) => {
    const server = app.listen(port, '127.0.0.1', () => resolve(server));
  });
}

async function maybeFail(res, behavior) {
  if (behavior === 'ok') return false;
  if (behavior === '403') {
    res.status(403).json({ error: { type: 'auth_failed', message: 'fake 403' } });
    return true;
  }
  if (behavior === 'cloudflare') {
    res.status(403).set('Content-Type', 'text/html').send('<html><body>Sorry, you have been blocked cloudflare</body></html>');
    return true;
  }
  if (behavior === '500') {
    res.status(500).json({ error: { type: 'server_error', message: 'fake 500' } });
    return true;
  }
  if (behavior === '429') {
    res.status(429).json({ error: { type: 'rate_limit_error', message: 'fake 429' } });
    return true;
  }
  // 200 + application/json 但 body 是 HTML：中转站返回站点防护页时的真实形态。
  // 网关的 res.json() 会解析失败，走 invalid_json 分支。
  if (behavior === 'html-200') {
    res.status(200).set('Content-Type', 'application/json').send('<html><body>checking your browser</body></html>');
    return true;
  }
  // 上游错误信息里回显了收到的凭证：日志脱敏必须挡住这种
  if (behavior === 'key-echo-401') {
    res.status(401).json({ error: { type: 'auth_failed', message: 'invalid api key: sk-abcdef1234567890abcdef' } });
    return true;
  }
  return false;
}

function lastUserText(messages) {
  const arr = Array.isArray(messages) ? messages : [];
  const last = arr[arr.length - 1];
  if (!last) return '';
  return typeof last.content === 'string' ? last.content : JSON.stringify(last.content);
}

function streamChat(res, body) {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  if (behaviorHeader(body) === 'tool-call') return streamChatToolCall(res, body);
  // 逐字节切分多字节字符：验证 SSE 解码器的跨 chunk 状态是不是每流独立的。
  // 模块级共享 TextDecoder 时并发两路会互相抢残留字节，中文变成 U+FFFD。
  if (behaviorHeader(body) === 'stream-cjk') return streamChatCJK(res, body);
  // finish 帧之后单独补一帧只带 usage 的 chunk：OpenAI 在
  // stream_options.include_usage 下的真实行为
  if (behaviorHeader(body) === 'stream-usage-tail') return streamChatUsageTail(res, body);
  // 流中途上游明确报错
  if (behaviorHeader(body) === 'stream-error') return streamChatError(res, body);
  const parts = ['He', 'llo', '!'];
  writeSSEChunks(res, parts, (t) => JSON.stringify({ id: 'fake-chat-1', model: body.model, choices: [{ index: 0, delta: { content: t }, finish_reason: null }] }), () => JSON.stringify({ id: 'fake-chat-1', model: body.model, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 } }), '[DONE]');
}

// 把整个 SSE 响应（内容帧 + finish 帧 + [DONE]）按单字节切开推送：每个事件的
// JSON 本身完整，但 TCP chunk 边界会落在 UTF-8 多字节序列中间，用来验证
// SSE 解码器的跨 chunk 残留状态是每流独立的。文本取自请求里最后一条 user 消息。
async function streamChatCJK(res, body) {
  const text = lastUserText(body.messages) || '中文';
  const frames =
    `data: ${JSON.stringify({ id: 'fake-chat-cjk', model: body.model, choices: [{ index: 0, delta: { content: text }, finish_reason: null }] })}\n\n` +
    `data: ${JSON.stringify({ id: 'fake-chat-cjk', model: body.model, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n` +
    'data: [DONE]\n\n';
  const bytes = Buffer.from(frames, 'utf8');
  for (let i = 0; i < bytes.length; i++) {
    res.write(bytes.subarray(i, i + 1));
    // 每个字节之间让出事件循环，确保两路并发请求的字节真正交错到达
    await new Promise((r) => setImmediate(r));
  }
  res.end();
}

function streamChatUsageTail(res, body) {
  const parts = ['Hi', '!'];
  let i = 0;
  const timer = setInterval(() => {
    if (i < parts.length) {
      res.write(`data: ${JSON.stringify({ id: 'fake-chat-ut', model: body.model, choices: [{ index: 0, delta: { content: parts[i] }, finish_reason: null }] })}\n\n`);
      i++;
      return;
    }
    if (i === parts.length) {
      // finish 帧本身不带 usage
      res.write(`data: ${JSON.stringify({ id: 'fake-chat-ut', model: body.model, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`);
      i++;
      return;
    }
    if (i === parts.length + 1) {
      // 单独的 usage 帧：choices 为空数组
      res.write(`data: ${JSON.stringify({ id: 'fake-chat-ut', model: body.model, choices: [], usage: { prompt_tokens: 1000, completion_tokens: 500, total_tokens: 1500, prompt_tokens_details: { cached_tokens: 800 } } })}\n\n`);
      i++;
      return;
    }
    res.write('data: [DONE]\n\n');
    clearInterval(timer);
    res.end();
  }, 5);
}

function streamChatError(res, body) {
  res.write(`data: ${JSON.stringify({ id: 'fake-chat-err', model: body.model, choices: [{ index: 0, delta: { content: '开头' }, finish_reason: null }] })}\n\n`);
  setTimeout(() => {
    res.write(`data: ${JSON.stringify({ error: { type: 'server_error', message: 'upstream blew up mid-stream' } })}\n\n`);
    res.end();
  }, 10);
}

function streamResponses(res, body) {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  if (behaviorHeader(body) === 'tool-call') return streamResponsesToolCall(res, body);
  const parts = ['He', 'llo', '!'];
  writeSSEChunks(
    res, parts,
    (t) => JSON.stringify({ type: 'response.output_text.delta', delta: t }),
    () => JSON.stringify({ type: 'response.completed', response: { id: 'fake-resp-1', model: body.model, usage: { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 } } }),
    null
  );
}

function streamMessages(res, body) {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  if (behaviorHeader(body) === 'tool-call') return streamMessagesToolCall(res, body);
  const withCache = behaviorHeader(body) === 'cache-hit';
  const parts = ['He', 'llo', '!'];
  let i = 0;
  // 真实 Anthropic 流的第一个事件是 message_start，输入侧 usage 和缓存命中量
  // 只在这里出现；收尾的 message_delta 只报 output_tokens。
  res.write(`data: ${JSON.stringify({
    type: 'message_start',
    message: {
      id: 'fake-msg-stream-1', type: 'message', role: 'assistant', model: body.model,
      usage: withCache
        ? { input_tokens: 6, output_tokens: 0, cache_read_input_tokens: 100, cache_creation_input_tokens: 20 }
        : { input_tokens: 6, output_tokens: 0 },
    },
  })}\n\n`);
  const timer = setInterval(() => {
    if (i < parts.length) {
      res.write(`data: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: parts[i] } })}\n\n`);
      i++;
    } else {
      res.write(`data: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 3 } })}\n\n`);
      res.write(`data: ${JSON.stringify({ type: 'message_stop' })}\n\n`);
      clearInterval(timer);
      res.end();
    }
  }, 5);
}

// x-fake-behavior 是 header，不在 body 里；streamChat/streamResponses/streamMessages
// 只拿到了 body，behaviorFor(req) 又只在最外层的 route handler 里能拿到 req。
// 简化处理：直接把 behavior 字符串挂在 body 上传进来（见下面三个 route handler
// 里 streamXxx 调用前的赋值），避免为此重新设计整条调用链的参数传递。
function behaviorHeader(body) {
  return body.__fakeBehavior;
}

// 模拟 OpenAI Chat 的流式工具调用：tool_calls[0].function.arguments 按分段
// 字符串增量推送，最后一个 chunk 带 finish_reason: 'tool_calls'。
function streamChatToolCall(res, body) {
  const argParts = ['{"tz"', ':"UTC"}'];
  let i = 0;
  const timer = setInterval(() => {
    if (i === 0) {
      // 第一个 chunk：带 id/name，arguments 是这次的第一段
      res.write(`data: ${JSON.stringify({
        id: 'fake-chat-tool-stream-1', model: body.model,
        choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call_stream_abc', type: 'function', function: { name: 'get_time', arguments: argParts[0] } }] }, finish_reason: null }],
      })}\n\n`);
      i++;
    } else if (i < argParts.length) {
      res.write(`data: ${JSON.stringify({
        id: 'fake-chat-tool-stream-1', model: body.model,
        choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: argParts[i] } }] }, finish_reason: null }],
      })}\n\n`);
      i++;
    } else {
      res.write(`data: ${JSON.stringify({
        id: 'fake-chat-tool-stream-1', model: body.model,
        choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
        usage: { prompt_tokens: 20, completion_tokens: 8, total_tokens: 28 },
      })}\n\n`);
      res.write('data: [DONE]\n\n');
      clearInterval(timer);
      res.end();
    }
  }, 5);
}

// 模拟 Anthropic 的流式 tool_use：content_block_start(type:tool_use) ->
// content_block_delta(input_json_delta 分段) -> content_block_stop -> message_delta -> message_stop。
function streamMessagesToolCall(res, body) {
  const argParts = ['{"tz"', ':"UTC"}'];
  let phase = 0; // 0=start, 1..argParts.length=delta, 之后 stop -> message_delta -> message_stop
  const timer = setInterval(() => {
    if (phase === 0) {
      res.write(`data: ${JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'toolu_stream_abc', name: 'get_time', input: {} } })}\n\n`);
      phase++;
    } else if (phase <= argParts.length) {
      res.write(`data: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: argParts[phase - 1] } })}\n\n`);
      phase++;
    } else if (phase === argParts.length + 1) {
      res.write(`data: ${JSON.stringify({ type: 'content_block_stop', index: 0 })}\n\n`);
      phase++;
    } else if (phase === argParts.length + 2) {
      res.write(`data: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 5 } })}\n\n`);
      phase++;
    } else {
      res.write(`data: ${JSON.stringify({ type: 'message_stop' })}\n\n`);
      clearInterval(timer);
      res.end();
    }
  }, 5);
}

// 模拟 OpenAI Responses 的流式 function_call：output_item.added ->
// function_call_arguments.delta(分段) -> output_item.done -> response.completed。
function streamResponsesToolCall(res, body) {
  const argParts = ['{"tz"', ':"UTC"}'];
  let phase = 0;
  const timer = setInterval(() => {
    if (phase === 0) {
      res.write(`data: ${JSON.stringify({ type: 'response.output_item.added', output_index: 0, item: { type: 'function_call', call_id: 'call_stream_xyz', name: 'get_time' } })}\n\n`);
      phase++;
    } else if (phase <= argParts.length) {
      res.write(`data: ${JSON.stringify({ type: 'response.function_call_arguments.delta', output_index: 0, delta: argParts[phase - 1] })}\n\n`);
      phase++;
    } else if (phase === argParts.length + 1) {
      res.write(`data: ${JSON.stringify({ type: 'response.output_item.done', output_index: 0, item: { type: 'function_call', call_id: 'call_stream_xyz', name: 'get_time', arguments: argParts.join('') } })}\n\n`);
      phase++;
    } else {
      res.write(`data: ${JSON.stringify({ type: 'response.completed', response: { id: 'fake-resp-tool-stream-1', model: body.model, usage: { prompt_tokens: 18, completion_tokens: 7, total_tokens: 25 } } })}\n\n`);
      clearInterval(timer);
      res.end();
    }
  }, 5);
}

function writeSSEChunks(res, parts, encodeText, encodeFinish, doneMarker) {
  let i = 0;
  const timer = setInterval(() => {
    if (i < parts.length) {
      res.write(`data: ${encodeText(parts[i])}\n\n`);
      i++;
    } else {
      res.write(`data: ${encodeFinish()}\n\n`);
      if (doneMarker) res.write(`data: ${doneMarker}\n\n`);
      clearInterval(timer);
      res.end();
    }
  }, 5);
}
