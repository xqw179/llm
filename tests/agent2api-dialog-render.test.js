import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

// 渲染级测试：把诊断弹窗真的渲成 HTML，断言四块内容各在自己的页签里。
//
// 为什么不只跑纯函数：这次改动的实质是「诊断从页面流搬进弹窗」，纯函数全绿
// 也可能出现「弹窗根本没挂上」「页签是空的」—— 那种 bug 只有把组件渲染出来
// 才看得见。用 react-dom/server 渲一次，不引 jsdom，也不需要浏览器。

const here = path.dirname(fileURLToPath(import.meta.url));
const uiRoot = path.join(here, '..', 'ui');
// 打包产物里的 require('react') 要解析到 ui/node_modules，不是仓库根的。
const uiRequire = createRequire(path.join(uiRoot, 'package.json'));
const React = uiRequire('react');
const { renderToStaticMarkup } = uiRequire('react-dom/server');

/** 用 esbuild（UI 构建用的同一个）把 JSX 打成 CJS，再 require 进来。 */
async function loadComponent(entryRelative) {
  const esbuild = await import(path.join(uiRoot, 'node_modules', 'esbuild', 'lib', 'main.js'));
  const result = await esbuild.build({
    entryPoints: [path.join(uiRoot, 'src', entryRelative)],
    bundle: true,
    write: false,
    format: 'cjs',
    platform: 'node',
    jsx: 'automatic',
    external: ['react', 'react-dom', 'react/jsx-runtime'],
    logLevel: 'silent',
  });
  const module = { exports: {} };
  const fn = new Function('require', 'module', 'exports', result.outputFiles[0].text);
  fn(uiRequire, module, module.exports);
  return module.exports.default || module.exports;
}

const DIAG = {
  available: true,
  base: 'http://127.0.0.1:3065',
  logStats: {
    total: 258,
    matched: 258,
    max: 500,
    levels: ['debug', 'info', 'warn', 'error'],
    byLevel: { debug: 0, error: 17, info: 245, warn: 6 },
    byCategory: { account: 52, checkin: 6 },
  },
  categories: { account: '账号', checkin: '自动签到' },
  filters: { level: '', category: '', keyword: '', limit: 80 },
  logs: [{
    id: 7, ts: 1793000000000, level: 'error', category: 'upstream', message: 'upstream 429', data: null,
  }],
  requestErrors: [{
    id: 'r1', ts: 1793000000000, status: 429, model: 'glm-5.3',
    providerLabel: 'WorkBuddy', accountName: '604****7', durationMs: 812, error: 'rate limited',
  }],
  requestErrorTotal: 21,
  checkinRecords: [{
    rowId: 1, accountId: 'a1', ts: 1793000000000, date: '2026-10-26',
    accountName: '604****7', provider: 'workbuddy', outcome: 'already',
    ok: true, message: '今天已签到，请明天再来', error: null, source: 'manual', reason: '手动触发',
  }],
  schedule: {
    enabled: false,
    time: '00:01',
    running: false,
    nextRunAt: null,
    lastFiredDate: '2026-10-26',
    lastFiredToday: true,
    providers: ['workbuddy', 'raccoon'],
    lastResult: {
      at: 1792998907810, date: '2026-10-26', reason: '手动触发',
      total: 3, succeeded: 2, failedCount: 2, skipped: 0,
      // 上游写的是字符串数组（auto_checkin.rs::record_success 的格式），不是对象
      failed: ['17158734964（领取失败: 风控）', '16603336947（token 过期）'],
    },
  },
  errors: { logs: null, requestErrors: null, checkinRecords: null, schedule: null },
};

const Dialog = await loadComponent('agent2api/Agent2ApiDiagnosticsDialog.jsx');
const { expiryHint } = await loadComponent('agent2apiLogs.js');

const SNAP = {
  available: true,
  base: 'http://127.0.0.1:3065',
  loggedIn: true,
  status: 'ok',
  accountName: '604****7',
  accountType: 'workbuddy',
  tokenExpiresAt: 1795000000000,
  canRefresh: true,
  exposedModels: ['glm-5.3', 'glm-4.6'],
};

function html(tab, extra = {}) {
  return renderToStaticMarkup(React.createElement(Dialog, {
    diag: DIAG,
    diagError: null,
    diagLoading: false,
    onClose: () => {},
    onReload: () => {},
    level: '', setLevel: () => {},
    category: '', setCategory: () => {},
    keyword: '', setKeyword: () => {},
    keywordInput: '', setKeywordInput: () => {},
    snap: SNAP,
    expiryHint,
    initialTab: tab,
    ...extra,
  }));
}

test('诊断弹窗带齐四个页签，默认开在「失败请求」', () => {
  const out = html('errors');
  for (const label of ['失败请求', '签到台账', '事件日志', '自动签到', '凭证与模型']) {
    assert.equal(out.includes(label), true, `缺页签：${label}`);
  }
  assert.equal(out.includes('rate limited'), true, '失败请求的原因没渲染出来');
  // 角标用的是上游全量统计（requestErrorTotal=21），不是当前屏条数
  assert.equal(out.includes('>21<'), true, `失败请求角标应为 21，实际开头：${out.slice(0, 300)}`);
});

test('「签到台账」页签只渲染台账，不夹带日志与失败请求', () => {
  const out = html('checkin');
  assert.equal(out.includes('今天已签到，请明天再来'), true);
  assert.equal(out.includes('手动触发'), true);
  assert.equal(out.includes('rate limited'), false, '台账页不该出现失败请求的报错原文');
  assert.equal(out.includes('upstream 429'), false, '台账页不该出现事件日志');
});

test('「事件日志」页签带筛选控件，并按级别上色', () => {
  const out = html('logs');
  assert.equal(out.includes('upstream 429'), true);
  assert.equal(out.includes('只看错误'), true);
  assert.equal(out.includes('关键词（回车搜索）'), true);
  assert.equal(out.includes('自动签到'), true, '分类下拉应带出 diag.categories 的文案');
  assert.equal(out.includes('badge err'), true, 'error 级别应拿到 err 色调');
});

test('「自动签到」页签把「未启用」和后果说清楚', () => {
  const out = html('schedule');
  assert.equal(out.includes('未启用'), true);
  assert.equal(out.includes('没有谁会替你领积分'), true);
  assert.equal(out.includes('workbuddy、raccoon'), true);
});

test('「凭证与模型」页签把到期与开放模型搬进弹窗', () => {
  const out = html('creds');
  assert.equal(out.includes('604****7'), true, '当前账号没显示');
  assert.equal(out.includes('可自动续期'), true);
  assert.equal(out.includes('glm-5.3'), true, '开放模型没显示');
  assert.equal(out.includes('没有开放任何模型'), false);
  // 页面上不该再出现这两块 —— 它们已经搬进弹窗了
  assert.equal(out.includes('rate limited'), false);
});

test('「自动签到」页签按上游真实格式渲染失败明细（字符串数组）', () => {
  const out = html('schedule');
  assert.equal(out.includes('17158734964（领取失败: 风控）'), true, '字符串明细没原样渲染');
  assert.equal(out.includes('16603336947（token 过期）'), true);
  assert.equal(out.includes('共 2 条'), false, '明细已全部展示，不该写「共 N 条」');
  assert.equal(out.includes('>—<'), false, '不该出现空占位单元格');
});

test('诊断整体不可用时，弹窗照常打开并说明原因', () => {
  const out = html('errors', {
    diag: {
      available: false,
      base: 'http://127.0.0.1:3065',
      reason: 'connect ECONNREFUSED（目标未监听，服务可能没启动）',
    },
  });
  assert.equal(out.includes('读不到诊断数据'), true);
  assert.equal(out.includes('ECONNREFUSED'), true);
});
