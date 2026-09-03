// UsageLedger（token 用量总账）的回归测试：内存累计、落盘恢复、agent 识别。
// 纯 node --test，写盘用临时目录，不碰真实 logs/。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { UsageLedger, classifyAgent } from '../server/src/core/usageLedger.js';

function tmpLedgerPath(name) {
  return path.join(fs.mkdtempSync(path.join(os.tmpdir(), `llgw-ledger-${name}-`)), 'usage-ledger.json');
}

test('classifyAgent：常见下游 User-Agent 归类，空/未知保守', () => {
  assert.equal(classifyAgent('codex_cli_rs/0.42.0'), 'codex');
  assert.equal(classifyAgent('claude-cli/1.2.3 (external)'), 'claude-code');
  assert.equal(classifyAgent('ZCode/1.0 zai-glm'), 'zcode');
  assert.equal(classifyAgent('Mozilla/5.0 (Windows NT 10.0) Chrome/126.0'), 'browser');
  assert.equal(classifyAgent('curl/8.9.1'), 'curl');
  assert.equal(classifyAgent('OpenAI/NodeJS 4.2.0'), 'openai-sdk');
  assert.equal(classifyAgent('python-requests/2.31'), 'python');
  assert.equal(classifyAgent('node'), 'node');
  assert.equal(classifyAgent('SomeRandomTool/9.9'), 'other');
  assert.equal(classifyAgent(''), 'unknown');
  assert.equal(classifyAgent(undefined), 'unknown');
});

test('record：同 模型×provider×agent 累计，跨 agent 分行', () => {
  const ledger = new UsageLedger(tmpLedgerPath('mem'));
  ledger.record('m1', 'p1', 'codex', { input: 100, output: 10, cache_read: 80 });
  ledger.record('m1', 'p1', 'codex', { input: 50, output: 5 });
  ledger.record('m1', 'p1', 'zcode', { input: 200, output: 20 });
  const snap = ledger.snapshot();
  assert.equal(snap.groups.length, 2);
  const codex = snap.groups.find((g) => g.agent === 'codex');
  assert.equal(codex.calls, 2);
  assert.equal(codex.input_tokens, 150);
  assert.equal(codex.output_tokens, 15);
  assert.equal(codex.cache_read_tokens, 80);
  assert.equal(snap.by_agent.find((a) => a.agent === 'codex').calls, 2);
  assert.equal(snap.totals.calls, 3);
  assert.equal(snap.totals.input_tokens, 350);
});

test('record：usage 缺失/非数字按 0，调用次数仍 +1', () => {
  const ledger = new UsageLedger(tmpLedgerPath('zero'));
  ledger.record('m1', 'p1', 'codex', null);
  ledger.record('m1', 'p1', 'codex', { input: NaN, output: 'bad' });
  const snap = ledger.snapshot();
  assert.equal(snap.groups[0].calls, 2);
  assert.equal(snap.groups[0].input_tokens, 0);
  assert.equal(snap.totals.cache_hit_rate, null); // 没有有效 input
});

test('落盘后新实例恢复累计；损坏文件从零开始不抛错', () => {
  const file = tmpLedgerPath('persist');
  const a = new UsageLedger(file);
  a.record('m1', 'p1', 'codex', { input: 1000, output: 100 });
  a.flush();

  const b = new UsageLedger(file);
  assert.equal(b.snapshot().totals.input_tokens, 1000);
  b.record('m1', 'p1', 'codex', { input: 1 });
  b.flush();
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).groups[0].input_tokens, 1001);

  fs.writeFileSync(file, '{broken json');
  const c = new UsageLedger(file);
  assert.equal(c.snapshot().totals.calls, 0);
});

test('clear：清空内存并立即写空文件', () => {
  const file = tmpLedgerPath('clear');
  const ledger = new UsageLedger(file);
  ledger.record('m', 'p', 'a', { input: 1 });
  ledger.clear();
  assert.equal(ledger.snapshot().totals.calls, 0);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).groups.length, 0);
});

test('snapshot(sinceMs)：窗口内整组计入，窗口外整组剔除', () => {
  // 用可注入的 now 控制时间，不依赖真实时钟
  let fake = Date.now() - 40 * 86400_000; // 40 天前
  const file = tmpLedgerPath('window');
  const ledger = new UsageLedger(file, { now: () => fake });
  ledger.record('old-model', 'p', 'codex', { input: 100, output: 10 }); // 40 天前
  fake = Date.now() - 3 * 86400_000;
  ledger.record('fresh-model', 'p', 'codex', { input: 50, output: 5 });  // 3 天前
  ledger.flush();

  // 全量：不传参行为与旧版一致
  const all = ledger.snapshot();
  assert.equal(all.totals.calls, 2);
  assert.equal(all.groups.length, 2);

  // 近 7 天：只有 fresh-model
  const week = ledger.snapshot(Date.now() - 7 * 86400_000);
  assert.equal(week.groups.length, 1);
  assert.equal(week.groups[0].model, 'fresh-model');
  assert.equal(week.totals.calls, 1);
  assert.equal(week.totals.input_tokens, 50);
  assert.equal(week.by_agent[0].calls, 1, 'by_agent 也应随窗口过滤');

  // 窗口过窄：全空但不抛错，命中率 null
  const narrow = ledger.snapshot(Date.now());
  assert.equal(narrow.totals.calls, 0);
  assert.equal(narrow.totals.cache_hit_rate, null);

  // 窗口过滤必须跨重启可用（updated_at 落盘恢复）
  const reopened = new UsageLedger(file);
  const after = reopened.snapshot(Date.now() - 7 * 86400_000);
  assert.equal(after.groups.length, 1);
  assert.equal(after.groups[0].model, 'fresh-model');
});

test('snapshot(sinceMs)：updated_at 缺失/非法的旧组视为窗口外，不误判为活跃', () => {
  const file = tmpLedgerPath('legacy');
  const ledger = new UsageLedger(file);
  ledger.record('m1', 'p', 'codex', { input: 10 });
  ledger.flush();
  // 模拟旧版本落盘：手写一条没有 updated_at 的组
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  raw.groups.push({ key: 'm0::p::codex', model: 'm0', provider_id: 'p', agent: 'codex', calls: 3, input_tokens: 30, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0, updated_at: '' });
  fs.writeFileSync(file, JSON.stringify(raw));

  const reopened = new UsageLedger(file);
  const week = reopened.snapshot(Date.now() - 86400_000);
  assert.equal(week.groups.length, 1, '无 updated_at 的组不应进入窗口');
  assert.equal(week.groups[0].model, 'm1');
  // 全量视图仍包含它，历史数字不丢
  const all = reopened.snapshot();
  assert.equal(all.groups.length, 2);
  assert.equal(all.totals.calls, 4);
});
