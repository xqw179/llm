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
