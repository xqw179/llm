// 用**真实** Agent2API 数据渲染诊断弹窗，逐项断言。
//
// 单测里的 fixture 是我想象的上游形状；这个脚本拿 launcher 真在跑的那个网关
// 拉一次，能抓出「字段名猜错」这类只有真数据才暴露的问题 ——
// 比如 lastResult.failed 其实是字符串数组，而不是对象数组。
//
// 运行：node tests/manual-smoke/agent2api-dialog-live.mjs
// 前置：Agent2API 在 127.0.0.1:3065（或 config/providers.json 里配的地址）上跑着。
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const uiRoot = path.join(repo, 'ui');
const req = createRequire(path.join(uiRoot, 'package.json'));
const esbuild = await import(path.join(uiRoot, 'node_modules/esbuild/lib/main.js'));

async function load(entry) {
  const r = await esbuild.build({
    entryPoints: [path.join(uiRoot, 'src', entry)], bundle: true, write: false,
    format: 'cjs', platform: 'node', jsx: 'automatic',
    external: ['react', 'react-dom', 'react/jsx-runtime'], logLevel: 'silent',
  });
  const mod = { exports: {} };
  new Function('require', 'module', 'exports', r.outputFiles[0].text)(req, mod, mod.exports);
  return mod.exports.default || mod.exports;
}

const { loadConfig } = await import(path.join(repo, 'server/src/config/loader.js'));
const a2a = await import(path.join(repo, 'server/src/core/agent2api.js'));
const cfg = loadConfig(path.join(repo, 'config', 'providers.json'));
const diag = await a2a.collectDiagnostics(cfg, { limit: 80 });
const snap = await a2a.collectSnapshot(cfg);

const Dialog = await load('agent2api/Agent2ApiDiagnosticsDialog.jsx');
const { expiryHint } = await load('agent2apiLogs.js');
const React = req('react');
const { renderToStaticMarkup } = req('react-dom/server');

function render(tab) {
  return renderToStaticMarkup(React.createElement(Dialog, {
    diag, diagError: null, diagLoading: false,
    onClose: () => {}, onReload: () => {},
    level: '', setLevel: () => {}, category: '', setCategory: () => {},
    keyword: '', setKeyword: () => {}, keywordInput: '', setKeywordInput: () => {},
    snap, expiryHint, initialTab: tab,
  }));
}

const errTab = render('errors');
const logTab = render('logs');
const credTab = render('creds');
const schedTab = render('schedule');

let fails = 0;
function check(name, cond, extra = '') {
  if (cond) { console.log('PASS', name); } else { console.log('FAIL', name, extra); fails++; }
}

check('失败请求页签渲染出真实条数', errTab.includes(`最近 ${diag.requestErrors.length} 条`), errTab.match(/最近 \d+ 条/)?.[0]);
check('失败请求的角标=上游全量', errTab.includes(`>${diag.requestErrorTotal}<`), `期望 >${diag.requestErrorTotal}<`);
const firstErr = diag.requestErrors[0];
check('真实报错原文进了表格', firstErr ? errTab.includes(String(firstErr.error).slice(0, 20)) : false,
  firstErr ? String(firstErr.error).slice(0, 40) : 'no error rows');
check('事件日志页签有筛选控件', logTab.includes('只看错误') && logTab.includes('关键词（回车搜索）'));
check('日志级别角标=byLevel.error', logTab.includes(`>${diag.logStats.byLevel.error}<`),
  `期望 >${diag.logStats.byLevel.error}<`);
check('凭证页签显示开放模型', snap.exposedModels?.length ? credTab.includes(snap.exposedModels[0]) : credTab.includes('没有开放任何模型'));
check('自动签到页签如实说明已启用/未启用',
  schedTab.includes(diag.schedule.enabled ? '已启用' : '未启用'));
check('台账页签渲染真实账号名', (() => {
  const t = render('checkin');
  const name = diag.checkinRecords[0]?.accountName;
  return name ? t.includes(name) : true;
})());

console.log(fails === 0 ? `\nALL PASS (diag ${JSON.stringify(diag).length} bytes, snap accounts ${snap.accounts.length})` : `\n${fails} FAILED`);
process.exit(fails === 0 ? 0 : 1);
