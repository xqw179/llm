// 网关用量/日志统计：读 /api/usage 持久总账 + logs/*.jsonl 请求明细，输出控制台摘要与 HTML 看板
// 用法: node scripts/gateway-report.mjs [--fetch]   (--fetch 会先拉一次 /api/usage)
import fs from 'node:fs';
import path from 'node:path';

const ROOT = process.cwd();
const BASE = process.env.LLGW_BASE || 'http://127.0.0.1:17888';

// 管理密钥只从环境变量或本地配置读，绝不写死在源码里——这个文件会进版本库。
function resolveAdminKey() {
  if (process.env.LLGW_ADMIN) return process.env.LLGW_ADMIN;
  for (const candidate of ['config/providers.json', 'config/providers.local.json']) {
    try {
      const cfg = JSON.parse(fs.readFileSync(candidate, 'utf8'));
      if (cfg?.gateway?.admin_api_key) return cfg.gateway.admin_api_key;
    } catch {
      // 配置文件不存在或不可读时继续找下一个
    }
  }
  return '';
}
const ADMIN = resolveAdminKey();
const OUT_JSON = 'test-results/gateway/usage.json';

if (process.argv.includes('--fetch')) {
  const r = await fetch(`${BASE}/api/usage`, { headers: { Authorization: `Bearer ${ADMIN}` } });
  fs.mkdirSync(path.dirname(OUT_JSON), { recursive: true });
  fs.writeFileSync(OUT_JSON, await r.text());
  console.log('已刷新 usage.json', r.status);
}

const usage = JSON.parse(fs.readFileSync(OUT_JSON, 'utf8'));
const T = usage.totals;

// ---------- 日志明细 ----------
function readJsonl(file) {
  if (!fs.existsSync(file)) return [];
  const out = [];
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    const s = line.trim();
    if (!s) continue;
    try { out.push(JSON.parse(s)); } catch { /* skip */ }
  }
  return out;
}
let raw = [];
for (const f of ['logs/gateway.jsonl.1', 'logs/gateway.jsonl']) raw = raw.concat(readJsonl(f));
raw.sort((a, b) => String(a.at).localeCompare(String(b.at)));

// 分流：测试夹具（fake-upstream / 单测）会把 3ms 的假 provider 写进同一份日志，
// 真实流量按客户端 agent 判定；usage.by_agent 里 zcode+codex+other 与总调用数对得上。
const REAL_AGENTS = new Set(['zcode', 'codex', 'other', 'unknown']);
const logs = raw.filter((l) => REAL_AGENTS.has(String(l.client_agent)) && !String(l.model || '').includes('targeted'));
const testCount = raw.length - logs.length;

const pct = (arr, p) => {
  if (!arr.length) return 0;
  const s = [...arr].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor((s.length * p) / 100))];
};

// 状态码分布
const statusDist = {};
for (const l of logs) {
  const k = String(l.final_status || 'net');
  statusDist[k] = (statusDist[k] || 0) + 1;
}
const reqOk = logs.filter((l) => l.final_status === 200).length;
const reqFail = logs.length - reqOk;

// 失败归因：路由未命中（没选出 provider）vs 上游故障 vs 客户端取消 vs 参数错误
const errClass = { route_miss: 0, upstream: 0, client_abort: 0, bad_request: 0, rate_limit: 0, deprecated: 0 };
for (const l of logs) {
  if (l.final_status === 200) continue;
  const s = l.final_status;
  if (s === 499) errClass.client_abort++;
  else if (!l.provider_id) {
    if (s === 400) errClass.bad_request++;
    else if (s === 429) errClass.rate_limit++;
    else if (s === 410) errClass.deprecated++;
    else errClass.route_miss++;
  } else if (s === 429) errClass.rate_limit++;
  else if (s === 400 || s === 403) errClass.bad_request++;
  else errClass.upstream++;
}
const served = logs.length - errClass.client_abort;          // 排除用户主动取消
const upstreamServed = served - errClass.route_miss - errClass.bad_request - errClass.rate_limit - errClass.deprecated;
const upstreamFailRate = upstreamServed > 0 ? (errClass.upstream / upstreamServed) * 100 : 0;

// 提供商延迟（仅成功、有时长的）
const byProvider = {};
for (const l of logs) {
  const k = l.provider_id || '?';
  byProvider[k] ??= { calls: 0, ok: 0, durs: [], fails: {} };
  byProvider[k].calls++;
  if (l.final_status === 200) {
    byProvider[k].ok++;
    if (l.duration_ms > 0) byProvider[k].durs.push(l.duration_ms);
  } else {
    const s = String(l.final_status || 'net');
    byProvider[k].fails[s] = (byProvider[k].fails[s] || 0) + 1;
  }
}

// 重试（attempts > 1）
const retried = logs.filter((l) => Array.isArray(l.attempts) && l.attempts.length > 1).length;
const fallback = logs.filter((l) => Array.isArray(l.attempts) && l.attempts.some((a) => a.status && a.status !== 200)).length;

// 路由未命中集中在哪些模型（配置缺口，不是上游问题）
const missByModel = {};
for (const l of logs) {
  if (l.final_status === 200 || l.final_status === 499) continue;
  if (l.provider_id) continue;
  if (l.final_status === 400 || l.final_status === 429) continue;
  const k = `${l.model} | ${l.client_kind}`;
  missByModel[k] = (missByModel[k] || 0) + 1;
}
const missTop = Object.entries(missByModel).sort((a, b) => b[1] - a[1]).slice(0, 8);

// 按小时分布
const hourDist = Array(24).fill(0);
for (const l of logs) {
  const d = new Date(l.at);
  if (!isNaN(d)) hourDist[d.getHours()]++;
}

// ---------- 聚合 ----------
const byDay = (usage.by_day || usage.days || []).slice().sort((a, b) => a.date.localeCompare(b.date));
const agents = (usage.by_agent || []).slice().sort((a, b) => b.calls - a.calls);
const models = usage.groups.slice().sort((a, b) => b.calls - a.calls);

const totalIn = T.input_tokens;            // 上游视角总输入（cache_read 是它的子集，不能相加）
const billedIn = T.input_tokens - T.cache_read_tokens; // 真正按未命中计费的部分
const cacheRate = T.cache_hit_rate;

// 成本反推：有 cost 的 group 才计入，其余记为 0（自建/免费通道）
const costGroups = models.filter((m) => m.cost_usd > 0);

const costPerModel = {};
for (const m of costGroups) costPerModel[m.model] = (costPerModel[m.model] || 0) + m.cost_usd;
const topCost = Object.entries(costPerModel).sort((a, b) => b[1] - a[1]);

// ---------- 控制台 ----------
const fmt = (n) => {
  if (n >= 1e9) return (n / 1e9).toFixed(2) + 'B';
  if (n >= 1e6) return (n / 1e6).toFixed(2) + 'M';
  if (n >= 1e3) return (n / 1e3).toFixed(1) + 'k';
  return String(n);
};
console.log('=== 总账（持久累计） ===');
console.log(`  调用 ${T.calls} 次 | 输入 ${fmt(T.input_tokens)}（其中缓存读 ${fmt(T.cache_read_tokens)}）| 输出 ${fmt(T.output_tokens)}`);
console.log(`  缓存命中率 ${(cacheRate * 100).toFixed(1)}% | 实计费输入 ${fmt(billedIn)} | 总成本 $${T.cost_usd.toFixed(2)} | 平均每次 $${(T.cost_usd / T.calls).toFixed(4)}`);
console.log(`  平均输入/次 ${Math.round(totalIn / T.calls)} token | 平均输出/次 ${Math.round(T.output_tokens / T.calls)} token`);
console.log(`  输入输出比 ${(totalIn / T.output_tokens).toFixed(1)} : 1`);

console.log(`\n=== 请求明细（真实流量 ${logs.length} 条，已剔除 ${testCount} 条测试夹具） ===`);
console.log(`  成功 ${reqOk} | 失败 ${reqFail} | 失败率 ${((reqFail / logs.length) * 100).toFixed(2)}%`);
console.log('  失败归因:', JSON.stringify(errClass));
console.log(`  → 上游真实故障率（剔除路由未命中/参数错误/客户端取消）: ${upstreamFailRate.toFixed(2)}% (${errClass.upstream}/${upstreamServed})`);
console.log('  状态码:', JSON.stringify(statusDist));
console.log(`  发生重试 ${retried} 次 | 主动降级 ${fallback} 次`);

console.log('\n=== 提供商 ===');
for (const [k, v] of Object.entries(byProvider).sort((a, b) => b[1].calls - a[1].calls)) {
  console.log(
    `  ${k.padEnd(14)} 调用 ${String(v.calls).padStart(5)} | 成功 ${((v.ok / v.calls) * 100).toFixed(1)}% | ` +
    `p50 ${pct(v.durs, 50)}ms p95 ${pct(v.durs, 95)}ms` + (Object.keys(v.fails).length ? ` | 失败 ${JSON.stringify(v.fails)}` : ''),
  );
}

console.log('\n=== 成本 top ===');
for (const [m, c] of topCost.slice(0, 8)) console.log(`  ${m.padEnd(28)} $${c.toFixed(3)}  (${((c / T.cost_usd) * 100).toFixed(1)}%)`);

// ---------- HTML ----------
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

function barChart(data, { w = 860, h = 190, color = '#3b82f6', labelFmt = (d) => d.label, valueFmt = (d) => d.value } = {}) {
  const max = Math.max(...data.map((d) => d.value), 1);
  const pad = 26, bw = (w - pad * 2) / data.length;
  const bars = data.map((d, i) => {
    const bh = Math.max(1, (d.value / max) * (h - 52));
    const x = pad + i * bw, y = h - 26 - bh;
    return `<rect x="${x + bw * 0.12}" y="${y}" width="${Math.max(1, bw * 0.76)}" height="${bh}" fill="${color}" rx="2"><title>${esc(labelFmt(d))}: ${esc(valueFmt(d))}</title></rect>`;
  }).join('');
  const step = Math.ceil(data.length / 16);
  const labels = data.map((d, i) => (i % step === 0 ? `<text x="${pad + i * bw + bw / 2}" y="${h - 8}" text-anchor="middle" font-size="9" fill="#64748b">${esc(d.label)}</text>` : '')).join('');
  return `<svg viewBox="0 0 ${w} ${h}" width="100%" height="${h}">${bars}${labels}</svg>`;
}

function hbar(data, { w = 860, rowH = 26, color = '#6366f1' } = {}) {
  const max = Math.max(...data.map((d) => d.value), 1);
  const h = data.length * rowH + 8;
  return `<svg viewBox="0 0 ${w} ${h}" width="100%" height="${h}">${data.map((d, i) => {
    const bw = (d.value / max) * (w - 260);
    return `<text x="0" y="${i * rowH + 17}" font-size="12" fill="currentColor">${esc(d.label)}</text>
      <rect x="180" y="${i * rowH + 5}" width="${Math.max(2, bw)}" height="${rowH - 12}" fill="${color}" rx="3"><title>${esc(d.tip || d.value)}</title></rect>
      <text x="${186 + Math.max(2, bw)}" y="${i * rowH + 17}" font-size="11" fill="#64748b">${esc(d.text || d.value)}</text>`;
  }).join('')}</svg>`;
}

const dayData = byDay.map((d) => ({ label: d.date.slice(5), value: d.calls, tip: d.date, tokens: d.input_tokens + d.output_tokens, cost: d.cost_usd }));
const genData = byDay.map((d) => ({ label: d.date.slice(5), value: d.output_tokens / 1000, tip: d.date, out: d.output_tokens }));
const agentData = agents.filter((a) => a.calls > 20).map((a) => ({ label: a.agent, value: a.calls, tip: a.agent, text: `${a.calls} 次 · 输出 ${fmt(a.output_tokens)}` }));
const modelData = models.slice(0, 12).map((m) => ({ label: `${m.model} @${m.provider_id}`, value: m.calls, tip: m.model, text: `${m.calls} 次 · 命中 ${(m.cache_hit_rate * 100).toFixed(0)}% · $${m.cost_usd.toFixed(2)}` }));
const hourData = hourDist.map((v, i) => ({ label: String(i).padStart(2, '0'), value: v, tip: `${i}:00` }));

const peak = dayData.reduce((a, b) => (b.value > a.value ? b : a), dayData[0] || { label: '-', value: 0 });
const avgCalls = Math.round(T.calls / (byDay.length || 1));
const last7 = byDay.slice(-7);
const last7Calls = last7.reduce((a, d) => a + d.calls, 0);
const last7Out = last7.reduce((a, d) => a + d.output_tokens, 0);

const html = `<!DOCTYPE html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>LLM 网关用量与日志统计</title>
<style>
:root{--bg:#0f172a;--card:#111c33;--line:#1e2d4a;--fg:#e8eefc;--mut:#8fa3c4;--acc:#60a5fa}
@media (prefers-color-scheme:light){:root{--bg:#f6f8fb;--card:#fff;--line:#e2e8f0;--fg:#0f172a;--mut:#64748b;--acc:#2563eb}}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--fg);font:14px/1.6 -apple-system,"Segoe UI","Noto Sans SC",sans-serif;padding:28px}
.wrap{max-width:960px;margin:0 auto}
h1{font-size:22px;margin:0 0 4px}
.sub{color:var(--mut);font-size:13px;margin-bottom:22px}
.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(170px,1fr));gap:12px;margin-bottom:18px}
.kpi{background:var(--card);border:1px solid var(--line);border-radius:10px;padding:14px 16px}
.kpi .k{color:var(--mut);font-size:12px}
.kpi .v{font-size:24px;font-weight:650;margin-top:2px;letter-spacing:-.5px}
.kpi .n{color:var(--mut);font-size:11px;margin-top:2px}
.card{background:var(--card);border:1px solid var(--line);border-radius:10px;padding:16px 18px;margin-bottom:14px}
.card h2{font-size:14px;margin:0 0 10px;font-weight:600}
.card h2 span{color:var(--mut);font-weight:400;font-size:12px;margin-left:6px}
table{width:100%;border-collapse:collapse;font-size:13px}
th,td{text-align:left;padding:7px 8px;border-bottom:1px solid var(--line)}
th{color:var(--mut);font-weight:500;font-size:12px}
td.num,th.num{text-align:right;font-variant-numeric:tabular-nums}
.tag{display:inline-block;padding:1px 7px;border-radius:9px;font-size:11px;background:#1e3a8a22;color:var(--acc);border:1px solid #3b82f644}
.warn{background:#78350f22;border:1px solid #f59e0b44;color:#f59e0b}
.bad{background:#7f1d1d22;border:1px solid #ef444444;color:#ef4444}
footer{color:var(--mut);font-size:11px;margin-top:18px;text-align:center}
</style></head><body><div class="wrap">
<h1>LLM 网关用量与日志统计</h1>
<div class="sub">数据源：<code>/api/usage</code> 持久总账（跨重启累计，覆盖 ${byDay.length} 天） + <code>logs/gateway.jsonl*</code> 真实请求明细（${logs.length} 条，已剔除 ${testCount} 条测试夹具）</div>

<div class="grid">
  <div class="kpi"><div class="k">总调用</div><div class="v">${T.calls.toLocaleString()}</div><div class="n">日均 ${avgCalls} 次 · 峰值 ${peak.value} 次（${peak.label}）</div></div>
  <div class="kpi"><div class="k">总输入</div><div class="v">${fmt(totalIn)}</div><div class="n">含缓存读 ${fmt(T.cache_read_tokens)}</div></div>
  <div class="kpi"><div class="k">总输出</div><div class="v">${fmt(T.output_tokens)}</div><div class="n">平均 ${Math.round(T.output_tokens / T.calls)} token/次</div></div>
  <div class="kpi"><div class="k">缓存命中率</div><div class="v">${(cacheRate * 100).toFixed(1)}%</div><div class="n">省下 ${fmt(T.cache_read_tokens)} 重复输入</div></div>
  <div class="kpi"><div class="k">估算成本</div><div class="v">$${T.cost_usd.toFixed(2)}</div><div class="n">≈ ¥${(T.cost_usd * 7.2).toFixed(1)} · 每次 $${(T.cost_usd / T.calls).toFixed(4)}</div></div>
  <div class="kpi"><div class="k">上游故障率</div><div class="v">${upstreamFailRate.toFixed(1)}%</div><div class="n">整体失败 ${((reqFail / logs.length) * 100).toFixed(1)}%，其中路由未命中 ${errClass.route_miss} 次</div></div>
</div>

<div class="card"><h2>每日调用量<span>${byDay[0]?.date || ''} → ${byDay[byDay.length - 1]?.date || ''}</span></h2>
${barChart(dayData.map((d) => ({ label: d.label, value: d.value, tip: `${d.tip} ${d.value} 次` })), { color: '#3b82f6' })}</div>

<div class="card"><h2>每日输出 token（千）<span>最近 7 天 ${fmt(last7Out)}</span></h2>
${barChart(genData.map((d) => ({ label: d.label, value: d.value, tip: `${d.tip} ${Math.round(d.value)}k` })), { color: '#22c55e' })}</div>

<div class="card"><h2>调用方分布<span>按 agent 标识</span></h2>
${hbar(agentData.map((a) => ({ label: a.label, value: a.value, text: a.text })))}
</div>

<div class="card"><h2>热门模型 Top 12<span>模型 @ 提供商</span></h2>
${hbar(modelData.map((m) => ({ label: m.label, value: m.value, text: m.text })), { color: '#8b5cf6' })}</div>

<div class="card"><h2>提供商可靠性<span>来自请求明细</span></h2>
<table><thead><tr><th>提供商</th><th class="num">调用</th><th class="num">成功率</th><th class="num">p50</th><th class="num">p95</th><th>失败状态</th></tr></thead><tbody>
${Object.entries(byProvider).sort((a, b) => b[1].calls - a[1].calls).map(([k, v]) => `<tr><td>${esc(k)}</td><td class="num">${v.calls}</td><td class="num">${((v.ok / v.calls) * 100).toFixed(1)}%</td><td class="num">${pct(v.durs, 50)}ms</td><td class="num">${pct(v.durs, 95)}ms</td><td>${Object.entries(v.fails).map(([s, c]) => `<span class="tag ${String(s).startsWith('4') ? 'warn' : 'bad'}">${esc(s)}×${c}</span>`).join(' ') || '—'}</td></tr>`).join('')}
</tbody></table></div>

<div class="card"><h2>失败归因<span>${reqFail} 次失败拆解</span></h2>
${hbar([
    { label: '路由未命中（没选出通道）', value: errClass.route_miss, text: `${errClass.route_miss} 次 · ${((errClass.route_miss / reqFail) * 100).toFixed(0)}%` },
    { label: '上游故障（5xx/超时）', value: errClass.upstream, text: `${errClass.upstream} 次 · ${((errClass.upstream / reqFail) * 100).toFixed(0)}%` },
    { label: '客户端主动取消 499', value: errClass.client_abort, text: `${errClass.client_abort} 次 · ${((errClass.client_abort / reqFail) * 100).toFixed(0)}%` },
    { label: '参数/鉴权错误', value: errClass.bad_request, text: `${errClass.bad_request} 次` },
    { label: '限流 429', value: errClass.rate_limit, text: `${errClass.rate_limit} 次` },
    { label: '接口已下架 410', value: errClass.deprecated, text: `${errClass.deprecated} 次` },
  ], { color: '#ef4444' })}
</div>

<div class="card"><h2>成本构成<span>仅统计带价格的通道</span></h2>
<table><thead><tr><th>模型</th><th class="num">成本</th><th class="num">占比</th></tr></thead><tbody>
${topCost.map(([m, c]) => `<tr><td>${esc(m)}</td><td class="num">$${c.toFixed(3)}</td><td class="num">${((c / T.cost_usd) * 100).toFixed(1)}%</td></tr>`).join('')}
</tbody></table></div>

<div class="card"><h2>路由未命中集中点<span>配置缺口，不是上游故障</span></h2>
<table><thead><tr><th>模型 | 接口类型</th><th class="num">未命中次数</th><th class="num">占比</th></tr></thead><tbody>
${missTop.map(([k, v]) => `<tr><td>${esc(k)}</td><td class="num">${v}</td><td class="num">${((v / errClass.route_miss) * 100).toFixed(1)}%</td></tr>`).join('')}
</tbody></table>
<div class="sub" style="margin:8px 0 0">说明：这些请求没有选出任何可用通道（多为对应 provider 鉴权失效或在冷却期），与上游质量无关。</div>
</div>

<div class="card"><h2>调用时段分布<span>本地时间按小时</span></h2>
${barChart(hourData, { color: '#f59e0b', h: 150 })}</div>

<footer>生成于 ${new Date().toLocaleString('zh-CN')} · 脚本 scripts/gateway-report.mjs</footer>
</div></body></html>`;

fs.mkdirSync('test-results/gateway', { recursive: true });
fs.writeFileSync('test-results/gateway/usage-report.html', html);
console.log('\nHTML 已写入 test-results/gateway/usage-report.html');
