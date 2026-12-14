import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  loadConfig,
  normalizeModelDefaults,
  normalizeReasoningEffort,
  reasoningEffortFor,
  mergeConfigInPlace,
} from '../server/src/config/loader.js';
import {
  chatRequestToCanonical,
  responsesRequestToCanonical,
  canonicalToChatRequest,
  canonicalToResponsesRequest,
  canonicalToMessagesRequest,
} from '../server/src/adapters/normalize.js';

// 虚拟模型分组的默认思考强度（model_defaults）——配置层与编码层。
//
// 语义边界（用户明确要求）：
//   * 只对 openai-chat / openai-responses 上游生效，Anthropic 上游不注入、不映射 thinking。
//   * 请求显式给 reasoning_effort（或 Responses 的 reasoning.effort）时以请求为准。
//   * 同协议 / 跨协议都只发目标协议的规范形状（Chat: reasoning_effort，Responses: reasoning.effort）。
//
// 管理接口（GET/PUT /api/routes/:model/defaults、清理、诊断导出）在
// tests/reasoning-defaults-api.test.js。

function tempDir() { return fs.mkdtempSync(path.join(os.tmpdir(), 'llgw-reasoning-')); }

const MINIMAL_GATEWAY = { host: '127.0.0.1', port: 17888, local_api_key: 'k', admin_api_key: '' };

function writeConfig(extra) {
  const dir = tempDir();
  const configPath = path.join(dir, 'providers.json');
  fs.writeFileSync(configPath, JSON.stringify({ gateway: MINIMAL_GATEWAY, providers: [], routes: {}, ...extra }));
  return configPath;
}

// ---------------- 配置层 ----------------

test('loadConfig：旧配置没有 model_defaults 时补成空对象', () => {
  const cfg = loadConfig(writeConfig({}));
  assert.deepEqual(cfg.model_defaults, {}, '旧配置必须零迁移地得到一个空默认表');
});

test('loadConfig：读取并归一 model_defaults（大小写/空白），无值条目不落盘', () => {
  const cfg = loadConfig(writeConfig({
    providers: [{ id: 'p', type: 'openai-chat', base_url: 'https://e.invalid/v1', api_key: 'k' }],
    routes: { m: [{ provider_id: 'p' }] },
    model_defaults: { m: { reasoning_effort: '  HIGH ' }, empty: {}, blank: { reasoning_effort: null } },
  }));
  assert.deepEqual(cfg.model_defaults.m, { reasoning_effort: 'high' });
  // 没有值的条目直接不落：空对象会跟着导出/诊断扩散成噪声
  assert.equal(Object.hasOwn(cfg.model_defaults, 'empty'), false);
  assert.equal(Object.hasOwn(cfg.model_defaults, 'blank'), false);
  assert.equal(reasoningEffortFor(cfg, 'm'), 'high');
  assert.equal(reasoningEffortFor(cfg, 'unknown'), null);
  assert.equal(reasoningEffortFor(undefined, 'm'), null, '没有 cfg 也不能抛');
});

test('loadConfig：非法 reasoning_effort 让加载失败而不是静默丢弃', () => {
  assert.throws(() => loadConfig(writeConfig({ model_defaults: { m: { reasoning_effort: 'ultra' } } })),
    /reasoning_effort/);
  // 结构错了也要拒绝：字符串/数组都不是合法映射
  assert.throws(() => loadConfig(writeConfig({ model_defaults: ['high'] })), /model_defaults/);
  assert.throws(() => loadConfig(writeConfig({ model_defaults: { m: 'high' } })), /model_defaults/);
});

test('loadConfig：__proto__ 这类模型名不能污染对象原型', () => {
  const cfg = loadConfig(writeConfig({
    providers: [{ id: 'p', type: 'openai-chat', base_url: 'https://e.invalid/v1', api_key: 'k' }],
    routes: {},
    model_defaults: JSON.parse('{"__proto__":{"reasoning_effort":"high"}}'),
  }));
  assert.equal(({}).reasoning_effort, undefined, '原型不能被改写');
  assert.equal(reasoningEffortFor(cfg, '__proto__'), 'high', '__proto__ 作为普通键必须能存能读');
});

test('normalizeReasoningEffort：none/minimal 兼容，空值与 default/auto 视为未设置', () => {
  for (const value of ['none', 'minimal', 'low', 'medium', 'high']) {
    assert.equal(normalizeReasoningEffort(value), value);
  }
  for (const value of [null, undefined, '', '  ', 'default', 'AUTO', 42, {}]) {
    assert.equal(normalizeReasoningEffort(value), null, `${JSON.stringify(value)} 应视为未设置`);
  }
});

test('normalizeModelDefaults：null 得到空表，未知字段被丢弃（只认 reasoning_effort）', () => {
  assert.deepEqual(normalizeModelDefaults(null), {});
  assert.deepEqual(normalizeModelDefaults({ m: { reasoning_effort: 'low', extra: 1 } }), { m: { reasoning_effort: 'low' } });
});

test('mergeConfigInPlace：热重载同时替换 model_defaults（cfg 引用不变）', () => {
  const dir = tempDir();
  const configPath = path.join(dir, 'providers.json');
  fs.writeFileSync(configPath, JSON.stringify({
    gateway: MINIMAL_GATEWAY, providers: [], routes: {},
    model_defaults: { m: { reasoning_effort: 'low' } },
  }));
  const cfg = loadConfig(configPath);
  const reference = cfg;
  const fresh = loadConfig(configPath);
  fresh.model_defaults = { m: { reasoning_effort: 'high' } };
  assert.equal(mergeConfigInPlace(cfg, fresh), true);
  assert.equal(reference, cfg, '就地合并，不替换对象引用');
  assert.deepEqual(cfg.model_defaults, { m: { reasoning_effort: 'high' } }, '热重载后必须生效');
});

// ---------------- 编码层：默认值注入 ----------------

const plainCanonical = () => chatRequestToCanonical({ model: 'm', messages: [{ role: 'user', content: 'hi' }] });

test('编码：Chat 上游补 reasoning_effort，Responses 上游补 reasoning.effort', () => {
  const chat = canonicalToChatRequest(plainCanonical(), { reasoningEffort: 'high' });
  assert.equal(chat.reasoning_effort, 'high');
  assert.equal(Object.hasOwn(chat, 'reasoning'), false, 'Chat 上游不该收到 reasoning 对象');

  const resp = canonicalToResponsesRequest(plainCanonical(), { reasoningEffort: 'high' });
  assert.deepEqual(resp.reasoning, { effort: 'high' });
  assert.equal(Object.hasOwn(resp, 'reasoning_effort'), false, 'Responses 上游必须收到规范形状 reasoning.effort');
});

test('编码：没有默认值时不注入任何 reasoning 字段', () => {
  const chat = canonicalToChatRequest(plainCanonical());
  assert.equal(Object.hasOwn(chat, 'reasoning_effort'), false);
  const resp = canonicalToResponsesRequest(plainCanonical());
  assert.equal(Object.hasOwn(resp, 'reasoning'), false);
});

test('编码：Anthropic 上游永不注入默认 effort，也不推断 budget_tokens', () => {
  const out = canonicalToMessagesRequest(plainCanonical(), { reasoningEffort: 'high', defaultMaxTokens: 64 });
  assert.equal(Object.hasOwn(out, 'reasoning'), false);
  assert.equal(Object.hasOwn(out, 'reasoning_effort'), false);
  assert.equal(Object.hasOwn(out, 'thinking'), false, 'Anthropic 侧只有请求显式给 thinking 才有该字段');
  assert.equal(out.max_tokens, 64, 'defaultMaxTokens 行为不受影响');
});

test('编码：Anthropic 上游只放行请求显式给的 thinking，绝不出现网关猜的 budget_tokens', () => {
  // 请求显式给了 thinking：照现有跨协议白名单原样透传（这是客户端自己的值）
  const canonical = chatRequestToCanonical({
    model: 'm',
    messages: [{ role: 'user', content: 'hi' }],
    thinking: { type: 'enabled', budget_tokens: 2048 },
  });
  const out = canonicalToMessagesRequest(canonical, { reasoningEffort: 'high', defaultMaxTokens: 8192 });
  assert.deepEqual(out.thinking, { type: 'enabled', budget_tokens: 2048 });
  // 关键：budget 来自请求本身（2048），不是网关按 high 推算出来的
  assert.equal(out.thinking.budget_tokens, 2048);

  // 请求没给 thinking：即使配了默认 high，也一个字都不能出现
  const empty = canonicalToMessagesRequest(plainCanonical(), { reasoningEffort: 'high' });
  assert.equal(JSON.stringify(empty).includes('budget_tokens'), false, '网关永不推断 budget');
  assert.equal(JSON.stringify(empty).includes('thinking'), false);

  // messages 入口的显式 thinking 走同协议透传，必须原样保留
  const fromMessages = {
    model: 'm', stream: false, max_tokens: 32,
    messages: [{ role: 'user', content: 'hi' }],
    system: null, tools: null, tool_choice: null,
    extra: { thinking: { type: 'enabled', budget_tokens: 1024 } }, extra_from: 'messages',
  };
  const same = canonicalToMessagesRequest(fromMessages, { reasoningEffort: 'high' });
  assert.deepEqual(same.thinking, { type: 'enabled', budget_tokens: 1024 }, '同协议显式 thinking 必须透传');
});

// ---------------- 编码层：显式值优先 ----------------

test('编码：请求显式 reasoning_effort 压过默认值（Chat 同协议）', () => {
  const explicit = chatRequestToCanonical({
    model: 'm', messages: [{ role: 'user', content: 'hi' }], reasoning_effort: 'low',
  });
  assert.equal(canonicalToChatRequest(explicit, { reasoningEffort: 'high' }).reasoning_effort, 'low');

  // 显式 'none' 也必须压过默认值：它是"关掉思考"，不能被网关改成 high
  const none = chatRequestToCanonical({
    model: 'm', messages: [{ role: 'user', content: 'hi' }], reasoning_effort: 'none',
  });
  assert.equal(canonicalToChatRequest(none, { reasoningEffort: 'high' }).reasoning_effort, 'none');
});

test('编码：Responses 显式 reasoning.effort 压过默认值，且保留其它 reasoning 成员', () => {
  const canonical = responsesRequestToCanonical({
    model: 'm',
    input: [{ role: 'user', content: 'hi' }],
    reasoning: { effort: 'low', summary: 'auto' },
  });
  const out = canonicalToResponsesRequest(canonical, { reasoningEffort: 'high' });
  assert.deepEqual(out.reasoning, { effort: 'low', summary: 'auto' }, '显式 effort 与 summary 都要保住');
});

test('编码：跨协议显式值换形状（chat 扁平 -> responses 对象；responses 对象 -> chat 扁平）', () => {
  const fromChat = chatRequestToCanonical({
    model: 'm', messages: [{ role: 'user', content: 'hi' }], reasoning_effort: 'minimal',
  });
  const toResp = canonicalToResponsesRequest(fromChat, { reasoningEffort: 'high' });
  assert.deepEqual(toResp.reasoning, { effort: 'minimal' });
  assert.equal(Object.hasOwn(toResp, 'reasoning_effort'), false);

  const fromResp = responsesRequestToCanonical({
    model: 'm', input: [{ role: 'user', content: 'hi' }], reasoning: { effort: 'medium' },
  });
  const toChat = canonicalToChatRequest(fromResp, { reasoningEffort: 'high' });
  assert.equal(toChat.reasoning_effort, 'medium');
  assert.equal(Object.hasOwn(toChat, 'reasoning'), false, 'reasoning 对象是入口协议的载体，不能发给 Chat 上游');
});

test('编码：Responses 上游客户端的非对象 reasoning 不覆盖成网关形状', () => {
  const canonical = plainCanonical();
  canonical.extra.reasoning = 'auto';
  const out = canonicalToResponsesRequest(canonical, { reasoningEffort: 'high' });
  assert.equal(out.reasoning, 'auto');
});

test('编码：默认值不改动其它请求字段（回归）', () => {
  const canonical = chatRequestToCanonical({
    model: 'm', messages: [{ role: 'user', content: 'hi' }], temperature: 0.2, max_tokens: 99, stream: true,
  });
  for (const out of [
    canonicalToChatRequest(canonical, { reasoningEffort: 'medium' }),
    canonicalToResponsesRequest(canonical, { reasoningEffort: 'medium' }),
  ]) {
    assert.equal(out.stream, true);
    assert.equal(out.temperature, 0.2);
  }
  assert.equal(canonicalToChatRequest(canonical, { reasoningEffort: 'medium' }).max_tokens, 99);
  assert.equal(canonicalToResponsesRequest(canonical, { reasoningEffort: 'medium' }).max_output_tokens, 99);
});
