import test from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeRole,
  chatRequestToCanonical,
  responsesRequestToCanonical,
  canonicalToChatRequest,
  canonicalToMessagesRequest,
} from '../server/src/adapters/normalize.js';

// OpenAI 的 developer 角色是 system 的别名。部分上游（实测 WorkBuddy
// copilot.tencent.com，2026-11-04）不认这个角色名，回 400
// "Illegal API invocation from an unapproved channel"。网关入口必须归一，
// 不能让 developer 出现在发给上游的请求体里。

test('normalizeRole 把 developer 归一成 system，其余原样', () => {
  assert.equal(normalizeRole('developer'), 'system');
  assert.equal(normalizeRole('system'), 'system');
  assert.equal(normalizeRole('user'), 'user');
  assert.equal(normalizeRole('assistant'), 'assistant');
  assert.equal(normalizeRole('tool'), 'tool');
  assert.equal(normalizeRole(undefined), undefined);
});

test('chat 入口：developer 变成 system 且不残留', () => {
  const canonical = chatRequestToCanonical({
    model: 'm',
    messages: [
      { role: 'developer', content: 'You are helpful.' },
      { role: 'user', content: 'hi' },
    ],
  });
  // 第一条 developer 被当作 system 提取
  assert.equal(canonical.system, 'You are helpful.');
  assert.equal(canonical.messages.length, 1);
  assert.equal(canonical.messages[0].role, 'user');

  // 编码回 chat 请求时，messages 里不能出现 developer
  const out = canonicalToChatRequest(canonical);
  const roles = (out.messages || []).map((m) => m.role);
  assert.ok(!roles.includes('developer'), `仍带 developer: ${roles.join(',')}`);
  assert.equal(out.messages[0].role, 'system');
});

test('chat 入口：developer 出现在非首位时也合并进 system', () => {
  const canonical = chatRequestToCanonical({
    model: 'm',
    messages: [
      { role: 'system', content: 'first system' },
      { role: 'user', content: 'q' },
      { role: 'developer', content: 'second system' },
      { role: 'system', content: 'third system' },
    ],
  });
  assert.equal(canonical.system, 'first system\n\nsecond system\n\nthird system');
  assert.deepEqual(canonical.messages.map((m) => m.role), ['user']);
  const out = canonicalToChatRequest(canonical);
  assert.deepEqual(out.messages.filter((m) => m.role === 'system').map((m) => m.content), [canonical.system]);
});

test('responses 入口：instructions 与所有 system/developer item 合并', () => {
  const canonical = responsesRequestToCanonical({
    model: 'm',
    instructions: 'instructions',
    input: [
      { role: 'user', content: 'q' },
      { role: 'developer', content: 'developer rules' },
      { role: 'system', content: 'system rules' },
    ],
  });
  assert.equal(canonical.system, 'instructions\n\ndeveloper rules\n\nsystem rules');
  assert.deepEqual(canonical.messages.map((m) => m.role), ['user']);
});

test('Anthropic 出口：system/developer 提升到顶层且 messages 只含合法角色', () => {
  const out = canonicalToMessagesRequest({
    model: 'm',
    stream: false,
    max_tokens: 64,
    system: 'top-level rules',
    system_cache_control: { type: 'ephemeral' },
    messages: [
      { role: 'user', content: 'question' },
      { role: 'system', content: 'middle rules' },
      { role: 'developer', content: 'developer rules' },
      { role: 'assistant', content: 'answer' },
      { role: 'unexpected', content: 'safe user fallback' },
    ],
  });
  assert.deepEqual(out.messages.map((m) => m.role), ['user', 'assistant', 'user']);
  assert.deepEqual(out.system, [{
    type: 'text',
    text: 'top-level rules\n\nmiddle rules\n\ndeveloper rules',
    cache_control: { type: 'ephemeral' },
  }]);
});

test('responses 入口：developer 同样归一', () => {
  const canonical = responsesRequestToCanonical({
    model: 'm',
    input: [
      { role: 'developer', content: 'You are helpful.' },
      { role: 'user', content: 'hi' },
    ],
  });
  assert.equal(canonical.system, 'You are helpful.');
  const roles = canonical.messages.map((m) => m.role);
  assert.ok(!roles.includes('developer'), `仍带 developer: ${roles}`);
});

test('chat 入口：多条 system/developer 交错时全部按顺序合并，空内容不产生空段', () => {
  const canonical = chatRequestToCanonical({
    model: 'm',
    messages: [
      { role: 'system', content: 'a' },
      { role: 'developer', content: [{ type: 'text', text: 'b' }] },
      { role: 'user', content: 'q' },
      { role: 'system', content: '   ' },
      { role: 'developer', content: 'c' },
      { role: 'assistant', content: 'r' },
    ],
  });
  assert.equal(canonical.system, 'a\n\nb\n\nc');
  assert.deepEqual(canonical.messages.map((m) => m.role), ['user', 'assistant']);
  const chat = canonicalToChatRequest(canonical);
  assert.deepEqual(chat.messages.filter((m) => m.role === 'system'), [{ role: 'system', content: 'a\n\nb\n\nc' }]);
});

test('responses 入口：instructions 作为前缀，多条 system/developer 依次追加', () => {
  const canonical = responsesRequestToCanonical({
    model: 'm',
    instructions: [{ type: 'text', text: 'head' }],
    input: [
      { role: 'system', content: 's1' },
      { role: 'user', content: 'q' },
      { role: 'developer', content: 'd1' },
      { type: 'function_call', call_id: 'c1', name: 'f', arguments: '{}' },
      { role: 'developer', content: 'd2' },
      { role: 'system', content: 's2' },
    ],
  });
  assert.equal(canonical.system, 'head\n\ns1\n\nd1\n\nd2\n\ns2');
  assert.ok(canonical.messages.every((m) => m.role !== 'system' && m.role !== 'developer'));
});

test('Anthropic 出口：无顶层 system 时中段 system/developer 合并成顶层字符串，messages 只留 user/assistant', () => {
  const out = canonicalToMessagesRequest({
    model: 'm',
    stream: false,
    max_tokens: 32,
    system: null,
    messages: [
      { role: 'system', content: 'only rules' },
      { role: 'user', content: 'q1' },
      { role: 'developer', content: 'later rules' },
      { role: 'assistant', content: 'a1' },
    ],
  });
  assert.equal(out.system, 'only rules\n\nlater rules');
  assert.deepEqual(out.messages.map((m) => m.role), ['user', 'assistant']);
  // tool 轮次仍然合法（Anthropic 用 user + tool_result 表示）
  const withTool = canonicalToMessagesRequest({
    model: 'm', max_tokens: 32,
    messages: [
      { role: 'assistant', content: '', tool_calls: [{ id: 't1', name: 'f', arguments: '{}' }] },
      { role: 'tool', tool_call_id: 't1', content: 'ok' },
    ],
  });
  const roles = new Set(withTool.messages.map((m) => m.role));
  assert.deepEqual([...roles].sort(), ['assistant', 'user']);
});
