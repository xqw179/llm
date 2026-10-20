// 按公开刊例价重算网关真实用量成本（不依赖网关上报的 cost_usd，因为它对订阅/免费通道记 0）
// 用法: node scripts/price-recalc.mjs
import fs from 'node:fs';

const FX = 7.2; // CNY per USD，用于统一口径
const usage = JSON.parse(fs.readFileSync('test-results/gateway/usage.json', 'utf8'));

// ---------- 价格表 ----------
// cur: 'CNY' | 'USD'；inMiss 未命中输入 / inHit 缓存命中输入 / out 输出；均按 1M token
// src 记录来源，便于复核；null 表示未找到公开价，用同档近似并在报告里标注
const PRICE = {
  'deepseek-v4.1-flash':   { cur: 'CNY', inMiss: 1.0,  inHit: 0.02,  out: 4.0,  src: 'DeepSeek 官方（低谷价，高峰×2）' },
  'deepseek-v4-flash-0731':{ cur: 'CNY', inMiss: 1.5,  inHit: 0.05,  out: 4.5,  src: 'DeepSeek 官方 2026-08-17 调价（低谷）' },
  'zai/glm-5.3-flash':     { cur: 'CNY', inMiss: 0.8,  inHit: 0.23,  out: 2.8,  src: '智谱官方国内站' },
  'glm-5.3':               { cur: 'CNY', inMiss: 8.0,  inHit: 2.0,   out: 28.0, src: '智谱官方国内站' },
  'step-5-preview':        { cur: 'CNY', inMiss: 7.0,  inHit: 0.7,   out: 20.0, src: '阶跃官方（2026-10-14 后缓存价）' },
  'moonshotai/kimi-k3':    { cur: 'USD', inMiss: 3.0,  inHit: 0.30,  out: 15.0, src: 'Moonshot 刊例' },
  'kimi-k2.6':             { cur: 'USD', inMiss: 0.95, inHit: 0.095, out: 4.0,  src: 'Moonshot 刊例' },
  'gemini-3.8-flash':      { cur: 'USD', inMiss: 0.75, inHit: 0.1875, out: 3.75, src: 'Google 刊例' },
  'grok-4.7':              { cur: 'USD', inMiss: 2.0,  inHit: 0.5,   out: 6.0,  src: 'xAI 刊例' },
  'grok-4.6':              { cur: 'USD', inMiss: 2.0,  inHit: 0.5,   out: 6.0,  src: 'xAI 刊例（按 4.7 近似）' },
  'gpt-5.6-sol':           { cur: 'USD', inMiss: 5.0,  inHit: 0.5,   out: 30.0, src: 'OpenAI 官方' },
  'gpt-5.6-terra':         { cur: 'USD', inMiss: 2.0,  inHit: 0.2,   out: 12.0, src: 'OpenAI 官方（2026-07-30 起）' },
  'gpt-5.6-luna':          { cur: 'USD', inMiss: 0.2,  inHit: 0.02,  out: 1.2,  src: 'OpenAI 官方（2026-07-30 起）' },
  'gpt-6.1-sol':           { cur: 'USD', inMiss: 2.0,  inHit: 0.2,   out: 10.0, src: '聚合站刊例' },
  'gpt-6-sol':             { cur: 'USD', inMiss: 2.0,  inHit: 0.2,   out: 10.0, src: '聚合站刊例' },
  'claude-opus-5-thinking':{ cur: 'USD', inMiss: 4.0,  inHit: 0.4,   out: 20.0, src: 'Anthropic（按 Opus 5.5 现价）' },
  'claude-opus-4-8':       { cur: 'USD', inMiss: 4.0,  inHit: 0.4,   out: 20.0, src: 'Anthropic（按 Opus 5.5 现价近似）' },
  'MiMo-V2.6-Flash-New':   { cur: 'USD', inMiss: 0.14, inHit: 0.014, out: 0.28, src: '小米刊例' },
  'Atria-Dawn-Preview':    { cur: 'USD', inMiss: 1.0,  inHit: 0.1,   out: 4.0,  src: '⚠ 无公开价，按同级近似' },
  'codex-auto-review':     { cur: 'USD', inMiss: 0.2,  inHit: 0.02,  out: 1.2,  src: '⚠ 无公开价，按 Luna 近似' },
  // 中转站通道：按对应官方模型的价折算，用于衡量"这批 token 若真按官方价购买值多少"
  'anna/Gemini-3.8-Flash': { cur: 'USD', inMiss: 0.75, inHit: 0.1875, out: 3.75, src: '按 Gemini 3.8 Flash 官方价折算' },
  'anna/DeepSeek-V4-Flash':{ cur: 'CNY', inMiss: 1.5,  inHit: 0.05,  out: 4.5,  src: '按 DeepSeek 官方价折算' },
  'anna/DeepSeek-V4.1-Flash':{ cur: 'CNY', inMiss: 1.0, inHit: 0.02, out: 4.0,  src: '按 DeepSeek 官方价折算' },
  'anna/Mimo-V2.5':        { cur: 'USD', inMiss: 0.43, inHit: 0.043, out: 0.87, src: '按 MiMo 刊例折算' },
};

// ---------- 汇总 ----------
const byModel = {};
for (const g of usage.groups) {
  const k = g.model;
  byModel[k] ??= { calls: 0, in: 0, out: 0, cache: 0, reported: 0, providers: new Set() };
  byModel[k].calls += g.calls;
  byModel[k].in += g.input_tokens;
  byModel[k].out += g.output_tokens;
  byModel[k].cache += g.cache_read_tokens;
  byModel[k].reported += g.cost_usd || 0;
  byModel[k].providers.add(g.provider_id);
}

const rows = [];
let totalUSD = 0, totalReported = 0, unpricedIn = 0, unpricedOut = 0;
for (const [model, v] of Object.entries(byModel)) {
  const p = PRICE[model];
  const miss = Math.max(0, v.in - v.cache);
  let usd = null;
  if (p) {
    const local = (miss / 1e6) * p.inMiss + (v.cache / 1e6) * p.inHit + (v.out / 1e6) * p.out;
    usd = p.cur === 'CNY' ? local / FX : local;
    totalUSD += usd;
  } else {
    unpricedIn += v.in;
    unpricedOut += v.out;
  }
  totalReported += v.reported;
  rows.push({
    model, ...v, providers: [...v.providers], miss, usd,
    cny: usd === null ? null : usd * FX,
    reportedUSD: v.reported,
    src: p?.src || null,
    perCall: usd === null ? null : usd / v.calls,
  });
}
rows.sort((a, b) => (b.usd ?? -1) - (a.usd ?? -1));

const fmtM = (n) => (n / 1e6).toFixed(2) + 'M';
const money = (n) => n === null ? '—' : '$' + n.toFixed(2);

console.log(`=== 按公开刊例价重算（汇率 ${FX}） ===`);
console.log(`涉及 ${rows.length} 个模型，总输出 ${fmtM(rows.reduce((a, r) => a + r.out, 0))}，总输入 ${fmtM(rows.reduce((a, r) => a + r.in, 0))}`);
console.log('');
console.log('模型'.padEnd(26) + '调用'.padStart(6) + '未命中输入'.padStart(11) + '缓存读'.padStart(10) + '输出'.padStart(9) + '刊例价'.padStart(10) + '  单价/次');
for (const r of rows) {
  if (r.calls < 3 && !r.usd) continue;
  console.log(
    r.model.padEnd(26) +
    String(r.calls).padStart(6) +
    fmtM(r.miss).padStart(11) +
    fmtM(r.cache).padStart(10) +
    fmtM(r.out).padStart(9) +
    money(r.usd).padStart(10) +
    '  ' + (r.perCall !== null ? '$' + r.perCall.toFixed(4) : '无价'),
  );
}

console.log('\n=== 总计 ===');
console.log(`  按刊例价重算：$${totalUSD.toFixed(2)}  ≈ ¥${(totalUSD * FX).toFixed(0)}`);
console.log(`  网关上报成本：$${totalReported.toFixed(2)}  ≈ ¥${(totalReported * FX).toFixed(0)}`);
console.log(`  差额：$${(totalUSD - totalReported).toFixed(2)}（${totalReported > 0 ? ((totalUSD / totalReported - 1) * 100).toFixed(0) : '∞'}% 被漏记）`);
if (unpricedIn + unpricedOut > 0) {
  console.log(`  ⚠ 未定价模型残留：输入 ${fmtM(unpricedIn)} / 输出 ${fmtM(unpricedOut)}`);
}

console.log('\n=== 成本占比（按刊例价） ===');
for (const r of rows.filter((x) => x.usd !== null).slice(0, 6)) {
  console.log(`  ${r.model.padEnd(24)} $${r.usd.toFixed(2).padStart(7)}  ${((r.usd / totalUSD) * 100).toFixed(1).padStart(5)}%  调用占比 ${((r.calls / rows.reduce((a, x) => a + x.calls, 0)) * 100).toFixed(1)}%`);
}

// 降级场景：全部改走单价最低的可比模型
console.log('\n=== 如果全部降级到最便宜档 ===');
const totIn = rows.reduce((a, r) => a + r.in, 0);
const totCache = rows.reduce((a, r) => a + r.cache, 0);
const totOut = rows.reduce((a, r) => a + r.out, 0);
for (const [name, p] of [['deepseek-v4.1-flash (¥1/¥4)', PRICE['deepseek-v4.1-flash']], ['zai/glm-5.3-flash (¥0.8/¥2.8)', PRICE['zai/glm-5.3-flash']]]) {
  const cny = ((totIn - totCache) / 1e6) * p.inMiss + (totCache / 1e6) * p.inHit + (totOut / 1e6) * p.out;
  const usd = cny / FX;
  console.log(`  ${name.padEnd(28)} $${usd.toFixed(2)}（¥${cny.toFixed(0)}），比现状省 ${((1 - usd / totalUSD) * 100).toFixed(0)}%`);
}

// 缓存收益
const totalIn = usage.totals.input_tokens;
const totalCache = usage.totals.cache_read_tokens;
console.log('\n=== 缓存带来的节省（按 deepseek-v4.1-flash 刊例折算） ===');
const noCache = (totalIn / 1e6) * 1.0 / FX;
const withCache = ((totalIn - totalCache) / 1e6 * 1.0 + (totalCache / 1e6) * 0.02) / FX;
console.log(`  无缓存 $${noCache.toFixed(2)} → 实际 $${withCache.toFixed(2)}，省 $${(noCache - withCache).toFixed(2)}（${((1 - withCache / noCache) * 100).toFixed(1)}%）`);

fs.mkdirSync('test-results/gateway', { recursive: true });
fs.writeFileSync('test-results/gateway/price-recalc.json', JSON.stringify({ fx: FX, totalUSD, totalReported, rows }, null, 2));

// ---------- HTML ----------
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const top = rows.filter((r) => r.usd !== null).slice(0, 14);
const maxUsd = Math.max(...top.map((r) => r.usd), 0.01);
const bars = top.map((r, i) => {
  const w = (r.usd / maxUsd) * 420;
  return `<div class="row"><div class="lbl">${esc(r.model)}</div>
  <div class="bw"><div class="bar" style="width:${Math.max(2, w)}px"></div></div>
  <div class="val">$${r.usd.toFixed(2)}</div></div>`;
}).join('');

const html = `<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>按刊例价重算的调用成本</title>
<style>
:root{--bg:#f7f8fb;--card:#fff;--line:#e5e9f0;--fg:#101828;--mut:#667085;--acc:#3b6cf6;--warn:#b54708}
body{margin:0;background:var(--bg);color:var(--fg);font:14px/1.65 -apple-system,"Segoe UI","Noto Sans SC",sans-serif;padding:28px}
.wrap{max-width:900px;margin:0 auto}
h1{font-size:21px;margin:0 0 4px}
.sub{color:var(--mut);font-size:12.5px;margin-bottom:20px}
.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(180px,1fr));gap:12px;margin-bottom:18px}
.kpi{background:var(--card);border:1px solid var(--line);border-radius:10px;padding:14px 16px}
.kpi .k{color:var(--mut);font-size:12px}
.kpi .v{font-size:25px;font-weight:660;letter-spacing:-.6px;margin-top:2px}
.kpi .n{color:var(--mut);font-size:11px;margin-top:3px}
.kpi.hi{background:linear-gradient(180deg,#eff4ff,#fff);border-color:#c9d8ff}
.card{background:var(--card);border:1px solid var(--line);border-radius:10px;padding:16px 18px;margin-bottom:14px}
.card h2{font-size:13.5px;margin:0 0 12px;font-weight:620}
.card h2 span{color:var(--mut);font-weight:400;font-size:12px;margin-left:6px}
.row{display:flex;align-items:center;gap:10px;margin:7px 0;font-size:12.5px}
.lbl{width:200px;flex:none;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.bw{flex:1;border-left:1px solid var(--line);height:18px;display:flex;align-items:center}
.bar{height:14px;background:linear-gradient(90deg,#5b8def,#3b6cf6);border-radius:3px}
.val{width:66px;text-align:right;flex:none;font-variant-numeric:tabular-nums;color:var(--mut)}
table{width:100%;border-collapse:collapse;font-size:12.5px}
th,td{padding:7px 8px;border-bottom:1px solid var(--line);text-align:left}
th{color:var(--mut);font-weight:500;font-size:11.5px}
td.num,th.num{text-align:right;font-variant-numeric:tabular-nums}
.warn{color:var(--warn)}
.note{color:var(--mut);font-size:11.5px;margin-top:8px}
footer{color:var(--mut);font-size:11px;text-align:center;margin-top:16px}
</style></head><body><div class="wrap">
<h1>按公开刊例价重算的调用成本</h1>
<div class="sub">口径：用量取网关持久总账（${usage.groups.length} 组 / ${rows.reduce((a, r) => a + r.calls, 0)} 次调用），单价取各厂商公开刊例价，汇率 ${FX}。不采用网关上报的 cost_usd（订阅制与免费通道会被记成 0）。</div>

<div class="grid">
  <div class="kpi hi"><div class="k">按刊例价应花</div><div class="v">$${totalUSD.toFixed(2)}</div><div class="n">≈ ¥${(totalUSD * FX).toFixed(0)}</div></div>
  <div class="kpi"><div class="k">网关上报</div><div class="v">$${totalReported.toFixed(2)}</div><div class="n">≈ ¥${(totalReported * FX).toFixed(0)}</div></div>
  <div class="kpi"><div class="k">漏记差额</div><div class="v">$${(totalUSD - totalReported).toFixed(2)}</div><div class="n">上报只覆盖 ${((totalReported / totalUSD) * 100).toFixed(1)}%</div></div>
  <div class="kpi"><div class="k">平均每次</div><div class="v">$${(totalUSD / rows.reduce((a, r) => a + r.calls, 0)).toFixed(4)}</div><div class="n">按刊例价</div></div>
</div>

<div class="card"><h2>成本集中在哪<span>按刊例价</span></h2>${bars}</div>

<div class="card"><h2>逐模型明细</h2>
<table><thead><tr><th>模型</th><th class="num">调用</th><th class="num">未命中输入</th><th class="num">缓存读</th><th class="num">输出</th><th class="num">刊例价</th><th class="num">占比</th><th class="num">单价/次</th></tr></thead><tbody>
${rows.filter((r) => r.usd !== null).map((r) => `<tr><td>${esc(r.model)}</td><td class="num">${r.calls}</td><td class="num">${fmtM(r.miss)}</td><td class="num">${fmtM(r.cache)}</td><td class="num">${fmtM(r.out)}</td><td class="num">$${r.usd.toFixed(2)}</td><td class="num">${((r.usd / totalUSD) * 100).toFixed(1)}%</td><td class="num">$${r.perCall.toFixed(4)}</td></tr>`).join('')}
</tbody></table>
<div class="note">单价来源：DeepSeek / 智谱 / 阶跃取国内站人民币价（DeepSeek 取低谷价，高峰翻倍）；OpenAI / Anthropic / xAI / Google / Moonshot 取美元刊例。未命中输入 = 输入 − 缓存读。</div></div>

<div class="card"><h2>上报价 vs 刊例价<span>上报只对部分通道计价，且价目表可能过期</span></h2>
<table><thead><tr><th>模型</th><th class="num">网关上报</th><th class="num">刊例价</th><th class="num">倍差</th></tr></thead><tbody>
${rows.filter((r) => r.reportedUSD > 0.01 && r.usd).sort((a, b) => b.usd - a.usd).map((r) => `<tr><td>${esc(r.model)}</td><td class="num">$${r.reportedUSD.toFixed(2)}</td><td class="num">$${r.usd.toFixed(2)}</td><td class="num">${(r.usd / r.reportedUSD).toFixed(1)}×</td></tr>`).join('')}
</tbody></table>
<div class="note">倍差 &gt; 1 表示网关少记（多为聚合渠道低于刊例，或价目表过期）；倍差 &lt; 1 表示网关多记。两种方向同时存在，所以上报总额不能当预算依据。</div></div>

<footer>生成于 ${new Date().toLocaleString('zh-CN')} · scripts/price-recalc.mjs</footer>
</div></body></html>`;
fs.writeFileSync('test-results/gateway/price-recalc.html', html);
console.log('\nHTML 已写入 test-results/gateway/price-recalc.html');
