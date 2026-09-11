import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { detectBrokenProviders } from '../ui/src/brokenProviders.js';

// 纯逻辑回归：连续失败检测的口径必须与服务端熔断阈值一致。
// 日志输入约定是新在前（与 /api/logs 返回顺序一致）。

const ok = (seq, provider, at) => ({ seq, provider_id: provider, final_status: 200, at });
const bad = (seq, provider, status, error, at) => ({ seq, provider_id: provider, final_status: status, error, at });

describe('detectBrokenProviders', () => {
  it('连续失败达到阈值才报警，成功打断后重新计数', () => {
    // 新在前：时间倒序排列
    const logs = [
      bad(6, 'codex-local', 500, 'upstream_5xx', 'T00:06'),
      bad(5, 'codex-local', 500, 'upstream_5xx', 'T00:05'),
      ok(4, 'codex-local', 'T00:04'), // 成功打断：更早的失败不累计
      bad(3, 'codex-local', 503, 'upstream_5xx', 'T00:03'),
      bad(2, 'codex-local', 500, 'upstream_5xx', 'T00:02'),
      bad(1, 'codex-local', 500, 'upstream_5xx', 'T00:01'),
    ];
    // 当前连续段只有 2（seq5、seq6），阈值 3 不报警
    assert.deepEqual(detectBrokenProviders(logs, 3), []);
    // 同样的窗口，阈值 2 就该报：且 consecutive 只算打断后的 2 次
    const out = detectBrokenProviders(logs, 2);
    assert.equal(out.length, 1);
    assert.equal(out[0].consecutive, 2);
  });

  it('达到阈值时报告 provider、模型与最近错误', () => {
    const logs = [
      bad(3, 'pie', 503, 'upstream_5xx', 'T00:03'),
      bad(2, 'pie', 503, 'upstream_5xx', 'T00:02'),
      bad(1, 'pie', 503, 'upstream_5xx', 'T00:01'),
    ];
    const out = detectBrokenProviders(logs, 3);
    assert.equal(out.length, 1);
    assert.equal(out[0].provider_id, 'pie');
    assert.equal(out[0].consecutive, 3);
    assert.equal(out[0].lastError, 'upstream_5xx');
  });

  it('不同 provider 独立计数', () => {
    const logs = [
      bad(4, 'pie', 503, 'upstream_5xx', 'T00:04'),
      bad(3, 'merge', 500, 'upstream_5xx', 'T00:03'),
      bad(2, 'pie', 503, 'upstream_5xx', 'T00:02'),
      bad(1, 'merge', 500, 'upstream_5xx', 'T00:01'),
    ];
    const out = detectBrokenProviders(logs, 2);
    assert.equal(out.length, 2);
    assert.ok(out.every((b) => b.consecutive === 2));
  });

  it('无失败或低于阈值返回空数组', () => {
    assert.deepEqual(detectBrokenProviders([ok(1, 'merge', 'T00:01')], 3), []);
    assert.deepEqual(detectBrokenProviders([], 3), []);
    assert.deepEqual(detectBrokenProviders(undefined, 3), []);
  });
});
