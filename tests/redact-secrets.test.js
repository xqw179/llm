// 出站秘钥脱敏：规则单测 + 网关全链路断言（假上游真的收到占位符）。
//
// 两类断言分开放在一个文件里，是因为它们的失败含义不同：
//   - 规则单测失败 = 某种凭据形态没认出来（漏放行明文）
//   - 全链路失败 = 认出来了却没改到真正出网的 body（白做）
// 只要有一条失守，明文 key 就会到达中转站。
import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../server/src/app.js';
import { startFakeUpstream, lastReceivedRequests } from './fake-upstream.js';
import {
  redactText, redactDeep, redactOutbound, redactEnabled,
  REDACT_RULE_NAMES, shannonEntropy,
} from '../server/src/security/redact.js';

// ---- 规则层 ----

test('识别 OpenAI / Anthropic / 云厂商前缀 key', () => {
  assert.equal(redactText('sk-proj-abcdefghijklmnop1234'), '[REDACTED:openai_key]');
  assert.equal(redactText('sk-ant-api03-abcdefghijklmnop1234'), '[REDACTED:anthropic_key]',
    'sk-ant- 必须先于通用 sk- 命中，否则会被归成 openai_key');
  assert.equal(redactText('AKIAIOSFODNN7EXAMPLE'), '[REDACTED:cloud_access_key]');
  assert.equal(redactText('ghp_abcdefghijklmnopqrstuvwx'), '[REDACTED:github_token]');
  assert.equal(redactText('AIzaSyA1234567890abcdefghijklmnopqrstuv'), '[REDACTED:google_api_key]');
});

test('私钥块整块替换，不留下块体残片', () => {
  const pem = '-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA\nabcdEFGH\n-----END RSA PRIVATE KEY-----';
  const out = redactText(`配置如下:\n${pem}\n完毕`);
  assert.equal(out, '配置如下:\n[REDACTED:private_key]\n完毕');
  assert.equal(out.includes('MIIEow'), false, '块体内容不能残留');
});

test('连接串只吃密码，保留用户名和主机（上下文仍可读）', () => {
  const out = redactText('postgres://admin:hunter2pass@db.internal:5432/app');
  assert.equal(out, 'postgres://admin:[REDACTED:connection_password]@db.internal:5432/app');
});

test('Authorization 头只留 scheme', () => {
  assert.equal(
    redactText('Authorization: Bearer abcdefghijklmnop1234'),
    'Authorization: Bearer [REDACTED:bearer_token]',
  );
});

test('键值对凭据：保留引号，JSON 片段被脱敏后仍然可解析', () => {
  const out = redactText('{"password": "p@ssw0rd!", "user": "admin"}');
  assert.equal(out, '{"password": "[REDACTED:password]", "user": "admin"}');
  assert.doesNotThrow(() => JSON.parse(out), '脱敏后的 JSON 必须还能解析，否则模型看到的是坏配置');
  assert.deepEqual(JSON.parse(out).user, 'admin', '只改命中的值，不动其它字段');
});

test('null / 布尔 / 占位符不再套一层（幂等）', () => {
  assert.equal(redactText('token: null'), 'token: null');
  assert.equal(redactText('api_key: "null"'), 'api_key: "null"');
  const once = redactText('api_key=abcd1234efgh5678');
  assert.equal(redactText(once), once, '重复脱敏必须幂等，否则上下文会被越滚越乱');
});

test('普通文本不被误伤', () => {
  for (const text of [
    '订单号 ABC123，trace 4f2a1b',
    'https://example.com/path?x=1',
    '把 max_tokens 设成 4096',
    'SELECT * FROM users WHERE id = 12',
  ]) {
    assert.equal(redactText(text), text, `不该改动：${text}`);
  }
});

// 这一组是上线前实测踩出来的：把代码里的变量引用当成秘密替换掉，会把代码
// 改成语法错误（`const token = [REDACTED:token]()`），模型随后对着坏代码给出
// 错误建议——比不脱敏更糟。
test('代码里的变量引用 / 环境变量 / 成员访问不被改写', () => {
  for (const code of [
    'const apiKey = process.env.OPENAI_API_KEY',
    'const token = getAuthToken()',
    'api_key = os.environ["KEY"]',
    'token = refresh_token(client)',
    'password = config.db.password',
    'token = req.headers.token',
    'password: ${DB_PASSWORD}',
    'export API_KEY=$(cat key.txt)',
    'const password = await vault.read("db")',
  ]) {
    assert.equal(redactText(code), code, `不该改动代码：${code}`);
  }
});

test('硬编码字面量仍然被抓（与上一条的边界）', () => {
  assert.equal(redactText('api_key=abcd1234efgh5678'), 'api_key=[REDACTED:api_key]');
  assert.equal(redactText('password=hunter2pass'), 'password=[REDACTED:password]');
  // 大小写混合的点分密码更像人写的值，不能被"成员访问"排除项放过
  assert.equal(redactText('password=My.Pass.Word123'), 'password=[REDACTED:password]');
  // 结尾不是属性名的点分串（pass 不在属性名词表里）也必须抓
  assert.equal(redactText('password=admin.root.pass'), 'password=[REDACTED:password]');
});

// 熵判据（借自 gitleaks 的 generic-api-key）：占位词不该被替换，否则模型
// 看不懂配置意图，却一点也没减少泄露风险。
test('低熵占位词不被脱敏，高熵真值照抓', () => {
  for (const text of [
    'api_key=CHANGEME',
    'password=example',
    'api_key=0000000000',
    'password=xxxxxxxx',
    'token=placeholder',
  ]) {
    assert.equal(redactText(text), text, `占位词不该被改：${text}`);
  }
  assert.equal(redactText('api_key=9f8e7d6c5b4a3210'), 'api_key=[REDACTED:api_key]');
});

test('shannonEntropy：随机串显著高于自然语言词', () => {
  assert.ok(shannonEntropy('sk-proj-abcdefghijklmnop1234') > 4);
  assert.ok(shannonEntropy('example') < 2.8);
  assert.ok(shannonEntropy('password') < 2.8);
  assert.equal(shannonEntropy(''), 0);
  assert.equal(shannonEntropy('aaaa'), 0, '单字符重复的熵是 0');
});

// 已知取舍：点分串的"最后一段是不是代码属性名"能区分绝大多数情况，但
// admin.root.password 这种「长得完全像成员访问」的密码会漏掉。固定成测试，
// 让这条边界可查，而不是被当成 bug 反复"修"。
test('已知边界：形似成员访问的点分密码漏检（取舍，非缺陷）', () => {
  assert.equal(redactText('password=admin.root.password'), 'password=admin.root.password');
});

test('深度遍历只改字符串叶子，且不污染入参', () => {
  const body = {
    model: 'm',
    system: '用 sk-proj-abcdefghijklmnop1234 调接口',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'password=abcd1234efgh' }] }],
    tools: [{ type: 'function', function: { name: 'f', parameters: { type: 'object' } } }],
    stream: false,
  };
  const stats = { hits: 0, kinds: {} };
  const out = redactDeep(body, stats);
  assert.match(out.system, /\[REDACTED:openai_key\]/);
  assert.match(out.messages[0].content[0].text, /\[REDACTED:password\]/);
  assert.equal(out.stream, false, '非字符串叶子原样保留');
  assert.deepEqual(out.tools[0].function.parameters, { type: 'object' });
  assert.equal(body.system.includes('sk-proj-'), true, '入参不能被就地改写（同一 canonical 会被多个候选复用）');
  assert.equal(stats.hits, 2);
});

test('开关语义：未表态时继承网关默认，显式值优先', () => {
  assert.equal(redactEnabled({}, { redact_secrets: true }), true);
  assert.equal(redactEnabled({}, { redact_secrets: false }), false);
  assert.equal(redactEnabled({}, {}), false, '默认关闭，不改变既有行为');
  assert.equal(redactEnabled({ redact_secrets: false }, { redact_secrets: true }), false,
    'provider 显式关闭必须压过网关默认');
  assert.equal(redactEnabled({ redact_secrets: true }, { redact_secrets: false }), true);
});

test('redactOutbound：关闭时原样返回（引用相同，不产生无谓复制）', () => {
  const body = { messages: [{ role: 'user', content: 'sk-proj-abcdefghijklmnop1234' }] };
  const off = redactOutbound(body, { provider: {}, gateway: {} });
  assert.equal(off.body, body);
  assert.equal(off.enabled, false);
  // 开了但没命中，同样不做复制
  const clean = { messages: [{ role: 'user', content: '你好' }] };
  const on = redactOutbound(clean, { provider: { redact_secrets: true }, gateway: {} });
  assert.equal(on.body, clean);
  assert.equal(on.stats.hits, 0);
});

test('规则清单固定，避免误删规则时测试仍然全绿', () => {
  assert.deepEqual(REDACT_RULE_NAMES, [
    'private_key', 'connection_password', 'anthropic_key', 'openai_key',
    'stripe_key', 'cloud_access_key', 'google_api_key', 'github_token',
    'gitlab_token', 'npm_token', 'pypi_token', 'slack_token', 'slack_webhook',
    'jwt', 'bearer_token', 'credential_pair',
  ]);
});

// ---- 召回 / 精确度语料 ----
//
// 这一组是"改动规则后最容易悄悄退化"的地方：加一条正则常常修好一个漏检、
// 又新引入一个误伤，而单点断言看不出来。语料固定下来，任何一次改规则都要
// 同时守住两侧。

const SHOULD_REDACT = [
  ['OpenAI proj', 'sk-proj-abcdefghijklmnopqrstuvwxyz012345'],
  ['OpenAI 旧式', 'sk-abcdefghijklmnopqrstuvwx1234'],
  ['Anthropic', 'sk-ant-api03-abcdefghijklmnopqrstuvwx'],
  ['Stripe live', 'sk_live_' + 'Mock42'.repeat(4)],
  ['AWS AKIA', 'AKIAIOSFODNN7EXAMPLE'],
  ['AWS ASIA', 'ASIAIOSFODNN7EXAMPLE'],
  ['GitHub PAT', 'ghp_abcdefghijklmnopqrstuvwxyz0123456789'],
  ['GitHub 细粒度', 'github_pat_abcdefghijklmnopqrstuvwxyz0123456789'],
  ['GitLab', 'glpat-abcdefghijklmnopqrstuv'],
  ['npm', 'npm_abcdefghijklmnopqrstuvwxyz0123456789'],
  ['Google', 'AIzaSyA1234567890abcdefghijklmnopqrstuv'],
  ['Slack bot', ['xoxb', '1'.repeat(12), '2'.repeat(12), 'Mock42'.repeat(4)].join('-')],
  ['Slack webhook', 'https://hooks.slack.com/services/T000/B000/abcdefghijklmnopqrstuvwxyz'],
  ['PEM 私钥', '-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXk\n-----END OPENSSH PRIVATE KEY-----'],
  ['PostgreSQL 连接串', 'postgres://admin:sup3rs3cret@db:5432/app'],
  ['MySQL 连接串', 'mysql://root:MyP4ss!@localhost:3306/db'],
  ['Bearer 头', 'Authorization: Bearer abcdefghijklmnop1234567890'],
  ['JWT', 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U'],
  ['硬编码密码', '{"password": "hunter2pass"}'],
  ['硬编码 key', 'api_key = 9f8e7d6c5b4a3210'],
  ['点分密码', 'password=admin.root.pass'],
  ['带符号弱密码', 'password=p@ssw0rd!'],
];

const SHOULD_NOT_REDACT = [
  ['环境变量引用', 'const apiKey = process.env.OPENAI_API_KEY'],
  ['函数调用', 'const token = getAuthToken()'],
  ['Python 环境变量', 'api_key = os.environ["KEY"]'],
  ['成员访问', 'password = config.db.password'],
  ['模板变量', 'password: ${DB_PASSWORD}'],
  ['shell 命令替换', 'export KEY=$(cat key.txt)'],
  ['CHANGEME', 'api_key=CHANGEME'],
  ['your_token_here', 'api_key=your_token_here'],
  ['全零', 'api_key=0000000000'],
  ['placeholder', 'token=placeholder'],
  ['null', 'token: null'],
  ['普通文本', '把 max_tokens 设成 4096，订单号 ABC123'],
  ['URL', 'https://example.com/path?x=1'],
  ['UUID', '550e8400-e29b-41d4-a716-446655440000'],
  ['commit hash', 'commit f334d75ae9b2c8f1a3d4e5b6c7d8e9f0a1b2c3d4'],
  ['npm 包名', '"@anthropic-ai/sdk": "^0.30.0"'],
  ['SQL', 'SELECT token FROM sessions WHERE user_id = 12'],
  ['base64 图片', 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUg'],
  ['中文描述', '把 token 有效期设成 30 分钟'],
  ['TS 类型', 'interface Config { token?: string }'],
];

test('召回：22 类真实凭据形态全部被识别', () => {
  const missed = SHOULD_REDACT.filter(([, text]) => redactText(text) === text).map(([name]) => name);
  assert.deepEqual(missed, [], `这些形态漏检了：${missed.join(', ')}`);
});

test('精确：20 类正常内容全部原样通过', () => {
  const broken = SHOULD_NOT_REDACT
    .filter(([, text]) => redactText(text) !== text)
    .map(([name]) => name);
  assert.deepEqual(broken, [], `这些被误伤了：${broken.join(', ')}`);
});

// gitleaks 的 generic-api-key 用的就是这套组合判据（正则 + 熵 + stopwords），
// 这里验证它在本项目的两条边界上都站得住。
test('占位符与调用的边界（熵 + 词表 + 语法三层一起生效）', () => {
  // 熵低 → 放过
  assert.equal(redactText('api_key=changeme'), 'api_key=changeme');
  // 熵不低但词表命中 → 放过
  assert.equal(redactText('token=placeholder'), 'token=placeholder');
  // 熵高且非占位 → 抓
  assert.equal(redactText('token=aB3xK9mP2qR7'), 'token=[REDACTED:token]');
  // 语法是调用 → 放过（即使看起来像值）
  assert.equal(redactText('token=getValue()'), 'token=getValue()');
});

// ---- 全链路：假上游收到的是占位符 ----

const FAKE_PORT = 18804;
const GW_PORT = 18891;
const LOCAL_KEY = 'test-local-key';
const CONFIG_PATH = path.join(os.tmpdir(), `llgw-redact-config-${process.pid}-${Date.now()}.json`);
const LEDGER_PATH = path.join(os.tmpdir(), `llgw-redact-ledger-${process.pid}-${Date.now()}.json`);

const SECRET = 'sk-proj-abcdefghijklmnopqrstuvwxyz012345';
const PG_URL = 'postgres://app:s3cretpw@db.internal:5432/main';

let fakeServer;
let gwServer;
let app;

test.before(async () => {
  fakeServer = await startFakeUpstream(FAKE_PORT);
  const cfg = {
    gateway: {
      host: '127.0.0.1', port: GW_PORT, local_api_key: LOCAL_KEY, request_timeout_ms: 5000,
      persistent_logs: false,
    },
    providers: [
      {
        // 显式开启
        id: 'redacting', name: '开启脱敏', type: 'openai-chat',
        base_url: `http://127.0.0.1:${FAKE_PORT}`, api_key: 'upstream-key-1', enabled: true,
        timeout_ms: 5000, headers: { 'x-fake-behavior': 'ok' }, redact_secrets: true,
      },
      {
        // 显式关闭（压过网关默认）
        id: 'leaky', name: '关闭脱敏', type: 'openai-chat',
        base_url: `http://127.0.0.1:${FAKE_PORT}`, api_key: 'upstream-key-2', enabled: true,
        timeout_ms: 5000, headers: { 'x-fake-behavior': 'ok' }, redact_secrets: false,
      },
    ],
    routes: {
      'redact-model': [{ provider_id: 'redacting', priority: 1, enabled: true }],
      'leaky-model': [{ provider_id: 'leaky', priority: 1, enabled: true }],
    },
  };
  app = createApp(cfg, { configPath: CONFIG_PATH, ledgerPath: LEDGER_PATH });
  await new Promise((resolve) => { gwServer = app.listen(GW_PORT, '127.0.0.1', resolve); });
});

test.after(async () => {
  await new Promise((resolve) => gwServer.close(resolve));
  await new Promise((resolve) => fakeServer.close(resolve));
});

async function chat(model, content) {
  const res = await fetch(`http://127.0.0.1:${GW_PORT}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${LOCAL_KEY}` },
    body: JSON.stringify({ model, stream: false, messages: [{ role: 'user', content }] }),
  });
  return { status: res.status, body: await res.json() };
}

test('端到端：开启脱敏的 provider，上游收到的是占位符而不是明文', async () => {
  lastReceivedRequests.chat = null;
  const out = await chat('redact-model', `帮我看看这段配置:\napi_key=${SECRET}\n${PG_URL}`);
  assert.equal(out.status, 200);
  const received = JSON.stringify(lastReceivedRequests.chat);
  assert.equal(received.includes(SECRET), false, '明文 key 绝对不能出现在上游请求体里');
  assert.equal(received.includes('s3cretpw'), false, '连接串密码同样不能出网');
  // 值是 sk- 形态时按前缀式规则归类（openai_key），键值对规则只在值不像
  // 任何已知前缀时才接手。两种都是占位符，这里只要求"被换掉了"。
  assert.match(received, /\[REDACTED:(api_key|openai_key)\]/);
  assert.match(received, /\[REDACTED:connection_password\]/);
  // 上游仍然认得这是配置片段（上下文结构没被打碎）
  assert.match(received, /帮我看看这段配置/);
});

test('端到端：显式关闭的 provider 拿到原文（开关确实生效，而不是全局硬编码）', async () => {
  lastReceivedRequests.chat = null;
  const out = await chat('leaky-model', `api_key=${SECRET}`);
  assert.equal(out.status, 200);
  assert.match(JSON.stringify(lastReceivedRequests.chat), new RegExp(SECRET),
    '关闭脱敏时必须原样转发，否则这个开关就是假的');
});

test('端到端：命中只记类型与次数，日志里不出现明文', async () => {
  await chat('redact-model', `key=${SECRET}`);
  const entries = app.logs.list(50).filter((e) => e.redacted);
  assert.ok(entries.length > 0, '命中必须留下可观测记录');
  const entry = entries[0];
  assert.equal(entry.redacted_providers.includes('redacting'), true);
  assert.ok(entry.redacted_hits >= 1);
  assert.ok(entry.redacted_kinds.api_key >= 1 || entry.redacted_kinds.openai_key >= 1);
  const asText = JSON.stringify(entry);
  assert.equal(asText.includes(SECRET), false, '日志里泄漏原文等于换个地方泄密');
  assert.equal(asText.includes('sk-proj'), false);
});

test('端到端：干净请求不产生 redacted 字段（不给正常流量添噪声）', async () => {
  await chat('redact-model', '今天天气怎么样');
  const entries = app.logs.list(5);
  const latest = entries.find((e) => e.model === 'redact-model' && e.final_status === 200);
  assert.ok(latest, '请求日志必须落一条');
  assert.equal(Object.hasOwn(latest, 'redacted'), false);
});

// count_tokens 也必须走同一个口径：客户端换个端点就能把明文送出去，
// 等于这个过滤器不存在。
test('端到端：count_tokens 转发同样脱敏（否则换个端点就绕过）', async () => {
  const cfg = {
    gateway: { host: '127.0.0.1', port: GW_PORT + 1, local_api_key: LOCAL_KEY, request_timeout_ms: 5000, persistent_logs: false },
    providers: [{
      id: 'count-redacting', name: '计数也脱敏', type: 'anthropic-messages',
      base_url: `http://127.0.0.1:${FAKE_PORT}`, api_key: 'k', enabled: true,
      timeout_ms: 5000, redact_secrets: true,
    }],
    routes: { 'count-model': [{ provider_id: 'count-redacting', priority: 1, enabled: true }] },
  };
  const countApp = createApp(cfg, {
    configPath: path.join(os.tmpdir(), `llgw-count-config-${process.pid}-${Date.now()}.json`),
    ledgerPath: path.join(os.tmpdir(), `llgw-count-ledger-${process.pid}-${Date.now()}.json`),
  });
  const server = await new Promise((resolve) => {
    const s = countApp.listen(GW_PORT + 1, '127.0.0.1', () => resolve(s));
  });
  try {
    lastReceivedRequests.countTokens = null;
    const res = await fetch(`http://127.0.0.1:${GW_PORT + 1}/v1/messages/count_tokens`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${LOCAL_KEY}` },
      body: JSON.stringify({
        model: 'count-model',
        messages: [{ role: 'user', content: `我的 key 是 ${SECRET}` }],
      }),
    });
    assert.equal(res.status, 200);
    const received = JSON.stringify(lastReceivedRequests.countTokens);
    assert.equal(received.includes(SECRET), false, 'count_tokens 上游不能收到明文');
    assert.match(received, /\[REDACTED:openai_key\]/);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
