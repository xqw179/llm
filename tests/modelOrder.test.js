import test from 'node:test';
import assert from 'node:assert/strict';
import { rankModels, countProblems, isProblem, bucketOf, BUCKET } from '../ui/src/modelOrder.js';

// 排序是「第一屏回答哪里坏了」这件事的唯一实现，档位错一位，坏模型就会被
// 健康模型埋掉。
const health = (map) => (model, providerId) => map[`${providerId}::${model}`]
  || { className: 'unknown', label: '未测试' };

const providers = [{ id: 'a' }, { id: 'b' }];
const route = (providerId, enabled = true) => ({ provider_id: providerId, priority: 1, enabled });

test('bucketOf：无路由优先于一切，其次是零可用，再是候选全在失败', () => {
  assert.equal(bucketOf({ usable: 0, atRisk: false }, false), BUCKET.UNMOUNTED);
  assert.equal(bucketOf({ usable: 0, atRisk: false }, true), BUCKET.NO_ROUTE);
  assert.equal(bucketOf({ usable: 2, atRisk: true }, true), BUCKET.AT_RISK);
  assert.equal(bucketOf({ usable: 2, atRisk: false }, true), BUCKET.OK);
});

test('零可用排在最前，其次是候选全在失败，健康模型仍按字母序', () => {
  const routes = {
    'zzz-dead': [route('a')],           // a 冷却 → 零可用
    'aaa-risky': [route('a')],          // a 连续失败 → atRisk
    'mmm-ok': [route('a')],             // 正常
    'bbb-ok': [route('a')],             // 正常
    'ccc-unmounted': [],                // 未挂载
  };
  const rows = rankModels(
    Object.keys(routes),
    routes,
    providers,
    health({
      'a::zzz-dead': { className: 'cooling' },
      'a::aaa-risky': { className: 'degraded' },
      'a::mmm-ok': { className: 'ok' },
      'a::bbb-ok': { className: 'ok' },
    }),
  );
  assert.deepEqual(rows.map((r) => r.model), [
    'zzz-dead', 'aaa-risky', 'bbb-ok', 'mmm-ok', 'ccc-unmounted',
  ]);
  assert.deepEqual(rows.map((r) => r.bucket), [0, 1, 2, 2, 3]);
});

test('「需要处理」只数零可用与 atRisk，未挂载不算故障', () => {
  const routes = {
    dead: [route('a')],
    risky: [route('a')],
    ok: [route('a')],
    un: [],
  };
  const rows = rankModels(Object.keys(routes), routes, providers, health({
    'a::dead': { className: 'blocked' },
    'a::risky': { className: 'degraded' },
    'a::ok': { className: 'ok' },
  }));
  assert.equal(countProblems(rows), 2);
  assert.equal(isProblem(BUCKET.UNMOUNTED), false);
  assert.equal(isProblem(BUCKET.AT_RISK), true);
});

test('一好一坏不算 atRisk：还有一条真能打通', () => {
  const routes = { m: [route('a'), route('b')] };
  const rows = rankModels(['m'], routes, providers, health({
    'a::m': { className: 'degraded' },
    'b::m': { className: 'ok' },
  }));
  assert.equal(rows[0].bucket, BUCKET.OK);
  assert.equal(countProblems(rows), 0);
});

test('全部禁用也算零可用：不是 atRisk，是根本发不出去', () => {
  const routes = { m: [route('a', false)] };
  const rows = rankModels(['m'], routes, providers, health({}));
  assert.equal(rows[0].bucket, BUCKET.NO_ROUTE);
});

test('provider 已被删除的遗留路由不提供可用候选', () => {
  const routes = { m: [route('ghost')] };
  const rows = rankModels(['m'], routes, providers, health({}));
  assert.equal(rows[0].chain.usable, 0);
  assert.equal(rows[0].bucket, BUCKET.NO_ROUTE);
});
