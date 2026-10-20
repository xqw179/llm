// 额度/成本折算器：把实测字符量换算成 token，再按官方峰谷价算出真实花费
// 用法: node scripts/quota-calc.mjs
import fs from 'node:fs';

// ---------- 1) 字符 → token 估算 ----------
// 依据：DeepSeek 官方口径约 1 个汉字 ≈ 0.6 token；代码/英文约 3.5 字符 ≈ 1 token；
// 缩进空白约 4 字符 ≈ 1 token。分三类加权，给出区间（保守/激进）以便标注误差。
function estimateTokens(text) {
  let cjk = 0, ascii = 0, space = 0;
  for (const ch of text) {
    const c = ch.codePointAt(0);
    if (c > 0x2e80 && c < 0x9fff) cjk++;
    else if (ch === ' ' || ch === '\n' || ch === '\t') space++;
    else ascii++;
  }
  const mid = cjk * 0.6 + ascii / 3.5 + space / 4;
  return { mid: Math.round(mid), lo: Math.round(mid * 0.85), hi: Math.round(mid * 1.2), cjk, ascii, space };
}

// ---------- 2) 实测数据 ----------
const dev = JSON.parse(fs.readFileSync('test-results/anna/devtest.json', 'utf8'));
const samples = {};
const dir = 'test-results/anna/dev';
if (fs.existsSync(dir)) {
  for (const f of fs.readdirSync(dir)) {
    const t = fs.readFileSync(`${dir}/${f}`, 'utf8');
    samples[f.replace('-sample.md', '')] = estimateTokens(t);
  }
}

// 用实测字符均值（code 阶段 6 题）估算一次"代码问答"的输出 token
const codeAnswers = dev.code.map((r) => {
  const perChar = samples[r.model] ? samples[r.model].mid / samples[r.model].cjk : null;
  // 直接按 charsAvg 折算：mixed 文本平均 1 token ≈ 2.6 字符（代码为主）
  return { model: r.model, chars: r.charsAvg, tokMid: Math.round(r.charsAvg / 2.6), tokLo: Math.round(r.charsAvg / 3.1), tokHi: Math.round(r.charsAvg / 2.2) };
});

// ---------- 3) 官方价格（2026-08-17 调价后，元/百万 token） ----------
// 来源：DeepSeek 官方公告，峰谷定价；高峰 9:00-12:00 / 14:00-18:00，其余为低谷
const PRICE = {
  'V4-Flash': { peak: { inMiss: 3, inHit: 0.1, out: 9 }, off: { inMiss: 1.5, inHit: 0.05, out: 4.5 } },
  'V4-Pro': { peak: { inMiss: 9, inHit: 0.3, out: 27 }, off: { inMiss: 4.5, inHit: 0.15, out: 13.5 } },
};

// 一个代码问答的输入量：system + 上下文片段 + 问题，按输出的一半估（IDE 场景上下文通常更长，取 1.5 倍）
function costPerAnswer(model, tokOut, inRatio = 1.5, cacheHitRate = 0.5) {
  const p = PRICE[model];
  const tokIn = Math.round(tokOut * inRatio);
  const hit = Math.round(tokIn * cacheHitRate);
  const miss = tokIn - hit;
  const f = (pr, per) => ((pr.inHit * hit + pr.inMiss * miss + pr.out * tokOut) / 1e6) * per;
  return { peak: +f(p.peak, 1).toFixed(4), off: +f(p.off, 1).toFixed(4) };
}

// ---------- 4) 场景：一个月开发用量 ----------
const SCENARIOS = [
  { name: '轻度（每天 40 次问答）', perDay: 40 },
  { name: '中度（每天 80 次）', perDay: 80 },
  { name: '重度（每天 150 次，含 agent 循环）', perDay: 150 },
];
const WORKDAYS = 22;

console.log('=== 1. 一次代码问答的体量（实测 6 题均值） ===');
for (const c of codeAnswers) {
  console.log(`  ${c.model.padEnd(20)} 正文 ${String(c.chars).padStart(5)} 字符 → 输出约 ${c.tokMid} token（区间 ${c.tokLo}–${c.tokHi}）`);
}

const refModel = codeAnswers.find((c) => c.model.includes('DeepSeek')) || codeAnswers[0];
const tokPerAnswer = refModel.tokMid;
console.log(`\n  取 DeepSeek-V4-Flash 的 ${tokPerAnswer} token/次 作为基准`);

console.log('\n=== 2. 一个月跑多少 token ===');
for (const s of SCENARIOS) {
  const day = tokPerAnswer * s.perDay;
  console.log(`  ${s.name.padEnd(28)} ${(day / 1e3).toFixed(0)}k/天 → ${(day * WORKDAYS / 1e6).toFixed(2)}M/月（output）`);
}

console.log('\n=== 3. 换成官方按量付费要花多少钱（元/月） ===');
for (const s of SCENARIOS) {
  const monthlyOut = tokPerAnswer * s.perDay * WORKDAYS;
  const line = [];
  for (const m of ['V4-Flash', 'V4-Pro']) {
    const one = costPerAnswer(m, tokPerAnswer);
    const peak = (one.peak * s.perDay * WORKDAYS).toFixed(1);
    const off = (one.off * s.perDay * WORKDAYS).toFixed(1);
    line.push(`${m}: 高峰 ${peak} / 低谷 ${off}`);
  }
  console.log(`  ${s.name.padEnd(28)} ${line.join('  |  ')}`);
}

console.log('\n=== 4. 80 元按量能买多少 output token（只看输出，另计输入） ===');
for (const m of ['V4-Flash', 'V4-Pro']) {
  for (const [tag, p] of [['高峰', PRICE[m].peak], ['低谷', PRICE[m].off]]) {
    const tok = (80 / p.out) * 1e6;
    console.log(`  ${m} ${tag}：${(tok / 1e6).toFixed(2)}M output token`);
  }
}

console.log('\n=== 5. 回本线：80 元/月 的中转，要用满多少才划算 ===');
const perAnswerCost = costPerAnswer('V4-Flash', tokPerAnswer).off; // 用低谷价，对被比较方最有利
console.log(`  按 V4-Flash 低谷价，一次问答约 ¥${perAnswerCost}`);
console.log(`  80 元 ÷ ¥${perAnswerCost} ≈ ${Math.round(80 / perAnswerCost)} 次问答/月 才刚回本`);
console.log(`  折合每天 ${Math.round(80 / perAnswerCost / WORKDAYS)} 次（按 22 工作日）`);

console.log('\n=== 6. 实测吞吐折算（anna 10 并发窗口） ===');
// 昨日两轮满载实测：峰值 1079 tok/s、平均 731 tok/s；但 usage 已证实虚高
const realCps = 334; // 字/秒（DeepSeek-V4-Flash 实测，含 reasoning）
const realTokPerSec = Math.round(realCps / 2.6);
console.log(`  实测正文 ${realCps} 字/秒 ≈ ${realTokPerSec} token/秒（真实，非上报 usage）`);
console.log(`  满载 1 小时 ≈ ${(realTokPerSec * 3600 / 1e6).toFixed(2)}M token → 官方低谷价约 ¥${(realTokPerSec * 3600 / 1e6 * 4.5 + realTokPerSec * 3600 * 1.5 * 0.5 / 1e6 * 4.5).toFixed(2)}`);
