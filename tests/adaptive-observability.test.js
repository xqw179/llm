import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { UsageLedger } from '../server/src/core/usageLedger.js';
import { LogRing } from '../server/src/core/logger.js';
import { HealthStore } from '../server/src/core/health.js';
import { ConcurrencyLimiter } from '../server/src/core/concurrency.js';
import { pickCandidates } from '../server/src/core/router.js';
import { loadConfig } from '../server/src/config/loader.js';

const temp = (name) => path.join(fs.mkdtempSync(path.join(os.tmpdir(), `llgw-${name}-`)), 'data.json');

test('配置：旧连续失败阈值迁移到正式键，正式键优先且非法值仍拒绝', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'llgw-config-'));
  const file = path.join(dir, 'providers.json');
  const base = {
    gateway: {
      max_consecutive_failures: 7,
      host: '127.0.0.1', port: 17888,
      local_api_key: '', admin_api_key: '',
    },
    providers: [], routes: {},
  };
  try {
    fs.writeFileSync(file, JSON.stringify(base));
    const migrated = loadConfig(file);
    assert.equal(migrated.gateway.failure_threshold, 7);
    assert.equal(Object.hasOwn(migrated.gateway, 'max_consecutive_failures'), false);

    fs.writeFileSync(file, JSON.stringify({
      ...base,
      gateway: { ...base.gateway, failure_threshold: 4 },
    }));
    const preferred = loadConfig(file);
    assert.equal(preferred.gateway.failure_threshold, 4);

    fs.writeFileSync(file, JSON.stringify({
      ...base,
      gateway: { ...base.gateway, max_consecutive_failures: 0 },
    }));
    assert.throws(() => loadConfig(file), /failure_threshold 必须是 1-100 的整数/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});


test('UsageLedger：日桶和 cost 跨重启持久化，旧字段兼容', () => {
  let now = Date.parse('2026-09-01T12:00:00Z');
  const file = temp('daily');
  const ledger = new UsageLedger(file, { now: () => now });
  ledger.record('m', 'p', 'a', { input: 10, output: 2 }, { cost: 0.12 });
  now += 86400000;
  ledger.record('m', 'p', 'a', { input: 4, output: 1 }, { cost_usd: 0.03 });
  ledger.flush();
  const reopened = new UsageLedger(file);
  const snap = reopened.snapshot();
  assert.equal(snap.totals.cost_usd, 0.15);
  assert.deepEqual(snap.days.map((d) => d.date), ['2026-09-02', '2026-09-01']);
  assert.equal(snap.days[0].cost_usd, 0.03);
});

test('LogRing：JSONL 按大小轮转并保留上限，提示词/凭据不落盘', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'llgw-log-'));
  const file = path.join(dir, 'gateway.jsonl');
  const ring = new LogRing(10, { filePath: file, maxFileBytes: 1024, retention: 2 });
  const first = ring.add({ prompt: 'do not persist', api_key: 'sk-secret-1234567890', input_tokens: 4, message: 'safe' });
  for (let i = 0; i < 40; i += 1) ring.add({ type: 'event', message: 'x'.repeat(100) });
  assert.ok(fs.existsSync(file));
  assert.ok(fs.existsSync(`${file}.1`));
  assert.ok(!fs.existsSync(`${file}.3`));
  const text = [file, `${file}.1`, `${file}.2`].filter(fs.existsSync).map((p) => fs.readFileSync(p, 'utf8')).join('');
  assert.ok(!text.includes('do not persist'));
  assert.ok(!text.includes('sk-secret'));
  assert.equal(first.input_tokens, 4);
});

test('adaptive router：结合健康度/延迟排序，priority 模式保持原顺序', () => {
  const providers = [
    { id: 'slow', enabled: true, type: 'openai-chat' },
    { id: 'fast', enabled: true, type: 'openai-chat' },
  ];
  const routes = { m: [{ provider_id: 'slow', priority: 1 }, { provider_id: 'fast', priority: 2 }] };
  const normal = new HealthStore({ now: () => 1000 });
  assert.deepEqual(pickCandidates({ gateway: {}, providers, routes }, normal, 'm').map((x) => x.provider.id), ['slow', 'fast']);
  const adaptive = new HealthStore({ now: () => 1000 });
  adaptive.recordSuccess('slow', 'm', { duration_ms: 1000 });
  adaptive.recordSuccess('fast', 'm', { duration_ms: 10 });
  assert.equal(pickCandidates({ gateway: { routing_strategy: 'adaptive' }, providers, routes }, adaptive, 'm')[0].provider.id, 'fast');
});

test('ConcurrencyLimiter：达到 provider/route 上限时立即拒绝且释放幂等', () => {
  const limiter = new ConcurrencyLimiter({ now: () => 10 });
  const a = limiter.acquire({ providerId: 'p', routeKey: 'm::p', providerLimit: 1, routeLimit: 1 });
  assert.ok(a);
  assert.equal(limiter.acquire({ providerId: 'p', routeKey: 'm::p', providerLimit: 1, routeLimit: 1 }), null);
  a.release(); a.release();
  assert.ok(limiter.acquire({ providerId: 'p', routeKey: 'm::p', providerLimit: 1, routeLimit: 1 }));
});

test('UsageLedger：窗口总量取精确日桶，不把同组历史累计混入', () => {
  let now = Date.parse('2026-07-01T12:00:00Z');
  const ledger = new UsageLedger(temp('window-daily'), { now: () => now });
  ledger.record('same-model', 'p', 'a', { input: 100, output: 10 });
  now = Date.parse('2026-09-05T12:00:00Z');
  ledger.record('same-model', 'p', 'a', { input: 5, output: 1 });
  const snap = ledger.snapshot(Date.parse('2026-09-01T00:00:00Z'));
  assert.equal(snap.totals.input_tokens, 105, '兼容组视图仍是该组累计');
  assert.equal(snap.period_totals.input_tokens, 5, '窗口卡片必须使用精确日桶');
  assert.equal(snap.period_totals.calls, 1);
});

test('LogRing：状态包含轮转与磁盘指标但不暴露日志绝对路径', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'llgw-log-status-'));
  const file = path.join(dir, 'gateway.jsonl');
  const ring = new LogRing(3, { filePath: file, maxFileBytes: 2048, retention: 2 });
  ring.add({ type: 'safe' });
  const status = ring.status();
  assert.equal(status.persistent, true);
  assert.equal(status.memory_entries, 1);
  assert.equal(status.current_file_bytes > 0, true);
  assert.equal(Object.hasOwn(status, 'filePath'), false);
  assert.equal(Object.hasOwn(status, 'file_path'), false);
});

test('LogRing：热重载降低 retention 会立即清理超额轮转文件', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'llgw-log-prune-'));
  const file = path.join(dir, 'gateway.jsonl');
  const ring = new LogRing(3, { filePath: file, maxFileBytes: 512, retention: 5 });
  fs.writeFileSync(`${file}.2`, 'old');
  fs.writeFileSync(`${file}.5`, 'old');
  ring.configure({ retention: 1 });
  assert.equal(fs.existsSync(`${file}.2`), false);
  assert.equal(fs.existsSync(`${file}.5`), false);
});

test('HealthStore：连续失败阈值——单次抖动不冷却，达阈值后指数退避', () => {
  let now = 1000;
  const health = new HealthStore({ cooldownErrorMs: 100, cooldownAuthMs: 500, now: () => now, failureThreshold: 3 });
  // 1、2 次失败：只计数，仍可用
  health.recordFailure('p', 'm', 'upstream_5xx');
  health.recordFailure('p', 'm', 'upstream_5xx');
  assert.equal(health.isAvailable('p', 'm'), true, '未达阈值不应进入冷却');
  assert.equal(health.stats('p', 'm').consecutive_failures, 2);
  // 第 3 次：进入冷却，首个退避就是 base（100ms）
  health.recordFailure('p', 'm', 'upstream_5xx');
  assert.equal(health.isAvailable('p', 'm'), false, '达阈值必须进入冷却');
  assert.equal(health.cooldownUntil('p', 'm'), 1000 + 100, '阈值首次冷却 = base，不翻倍');
  now = 1150;
  assert.equal(health.isAvailable('p', 'm'), true, '冷却到期恢复可用');
  // 冷却到期不清零计数（只有成功清零）：再失败一次立刻重回冷却，且退避已升级
  health.recordFailure('p', 'm', 'upstream_5xx');
  assert.equal(health.isAvailable('p', 'm'), false, '未成功过的 provider 再失败立刻重回冷却');
  const over = health.stats('p', 'm').consecutive_failures - 3 + 1;
  assert.equal(health.cooldownUntil('p', 'm'), 1150 + 100 * Math.pow(2, Math.min(over - 1, 4)), '退避随失败次数升级');
  // 成功才清零：之后重新从 base 开始计
  now = 2000;
  health.recordSuccess('p', 'm');
  assert.equal(health.stats('p', 'm').consecutive_failures, 0);
  health.recordFailure('p', 'm', 'upstream_5xx');
  health.recordFailure('p', 'm', 'upstream_5xx');
  assert.equal(health.isAvailable('p', 'm'), true, '清零后重新积累 grace');
  health.recordFailure('p', 'm', 'upstream_5xx');
  assert.equal(health.cooldownUntil('p', 'm'), 2000 + 100, '成功清零后退避重新从 base 起');
  // 鉴权失败用更长的 base，同样要跨过阈值
  const auth = new HealthStore({ cooldownAuthMs: 500, now: () => 1000, failureThreshold: 2 });
  auth.recordFailure('q', 'm', 'auth_failed');
  assert.equal(auth.isAvailable('q', 'm'), true);
  auth.recordFailure('q', 'm', 'auth_failed');
  assert.equal(auth.isAvailable('q', 'm'), false);
  assert.equal(auth.cooldownUntil('q', 'm'), 1000 + 500);
  // 成功一次即清零 grace 计数
  auth.recordSuccess('q', 'm');
  assert.equal(auth.stats('q', 'm').consecutive_failures, 0);
  assert.equal(auth.isAvailable('q', 'm'), true);
});

test('HealthStore：快照带 state 与 threshold，供前端区分可用/告警/冷却', () => {
  const health = new HealthStore({ now: () => 1000, failureThreshold: 3 });
  health.recordSuccess('ok', 'm');
  health.recordFailure('warn', 'm', 'network');
  health.recordFailure('cool', 'm', 'network');
  health.recordFailure('cool', 'm', 'network');
  health.recordFailure('cool', 'm', 'network');
  const byId = Object.fromEntries(health.snapshot().map((e) => [e.provider_id, e]));
  assert.equal(byId.ok.state, 'ok');
  assert.equal(byId.warn.state, 'degraded');
  assert.equal(byId.warn.available, true);
  assert.equal(byId.warn.consecutive_failures, 1);
  assert.equal(byId.warn.failure_threshold, 3);
  assert.equal(byId.cool.state, 'cooling');
  assert.equal(byId.cool.available, false);
});

test('HealthStore：路由可用性默认使用注入时钟', () => {
  let now = 1000;
  const health = new HealthStore({ cooldownErrorMs: 100, now: () => now });
  // 连续失败需达到阈值（默认 3）才进入冷却，单次抖动不冷却
  health.recordFailure('p', 'm', 'network');
  assert.equal(health.isAvailable('p', 'm'), true, '阈值未达时仍可用');
  health.recordFailure('p', 'm', 'network');
  assert.equal(health.isAvailable('p', 'm'), true, '阈值未达时仍可用');
  health.recordFailure('p', 'm', 'network');
  assert.equal(pickCandidates({ gateway: {}, providers: [{ id: 'p', enabled: true }], routes: { m: [{ provider_id: 'p' }] } }, health, 'm').length, 1, '全冷却时仍按设计放行最快恢复候选');
  assert.equal(health.isAvailable('p', 'm'), false);
  now = 1200;
  assert.equal(health.isAvailable('p', 'm'), true);
});
