#!/usr/bin/env node
// 查询 codex 账号的套餐额度。
//
// 上游只给百分比（used_percent），不给绝对 token 数，所以总量只能靠标定：
// 2026-10-21 在本机实测，每 1% 对应约 122,000 个未命中缓存的输入 token，
// 30 天窗口约 12.2M。标定方法见 docs 注释末尾。
//
// 用法：
//   node scripts/codex-quota.mjs                # 查当前用量
//   node scripts/codex-quota.mjs --json         # 输出原始 JSON
//
// 需要能连 chatgpt.com：默认走 gateway.egress_proxy（10808），可用 --proxy 覆盖。

import fs from 'node:fs';
import path from 'node:path';

const AUTH_DIR = '.zcode/cliproxy/auth';
const TOKENS_PER_PERCENT = 122_000;
const USAGE_URL = 'https://chatgpt.com/backend-api/wham/usage';

function parseArgs(argv) {
  const out = { json: false, proxy: 'http://127.0.0.1:10808', email: '' };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--json') out.json = true;
    else if (argv[i] === '--proxy') out.proxy = argv[++i];
    else if (argv[i] === '--email') out.email = argv[++i];
  }
  return out;
}

function loadAccounts(email) {
  if (!fs.existsSync(AUTH_DIR)) return [];
  const all = fs
    .readdirSync(AUTH_DIR)
    .filter((f) => f.startsWith('codex-') && f.endsWith('.json'))
    .map((f) => {
      try {
        const j = JSON.parse(fs.readFileSync(path.join(AUTH_DIR, f), 'utf8'));
        return { file: f, email: j.email || f, token: j.access_token, accountId: j.account_id };
      } catch {
        return null;
      }
    })
    .filter((a) => a && a.token && (!email || a.email === email));

  // 同一账号可能有多个凭据文件（-plus 后缀等），按 accountId 去重
  const seen = new Set();
  return all.filter((a) => {
    const key = a.accountId || a.email;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

async function queryUsage(account, proxy) {
  // 用系统 curl 而不是 fetch：Node 的 fetch 不认 http_proxy，而项目没有引入
  // undici 依赖，为了一个诊断脚本去装依赖不划算。
  const args = ['-sS', '-m', '25', '--fail-with-body'];
  if (proxy) args.push('-x', proxy);
  args.push(
    '-H', `Authorization: Bearer ${account.token}`,
    '-H', `chatgpt-account-id: ${account.accountId || ''}`,
    '-H', 'User-Agent: codex-cli/1.0',
    USAGE_URL,
  );
  try {
    const { execFileSync } = await import('node:child_process');
    const out = execFileSync('curl', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    return { data: JSON.parse(out) };
  } catch (e) {
    const detail = (e.stdout || e.stderr || e.message || '').toString().slice(0, 160);
    return { error: detail || '请求失败' };
  }
}

function fmtDuration(seconds) {
  if (!seconds || seconds < 0) return '-';
  const d = Math.floor(seconds / 86400);
  const h = Math.floor((seconds % 86400) / 3600);
  return d > 0 ? `${d} 天 ${h} 小时` : `${h} 小时`;
}

(async () => {
  const args = parseArgs(process.argv.slice(2));
  const accounts = loadAccounts(args.email);
  if (!accounts.length) {
    console.error(`没找到凭据：${AUTH_DIR}/codex-*.json`);
    process.exit(1);
  }

  const rows = [];
  for (const acc of accounts) {
    const { data, error } = await queryUsage(acc, args.proxy);
    rows.push({ account: acc.email, data, error });
  }

  if (args.json) {
    console.log(JSON.stringify(rows, null, 2));
    return;
  }

  for (const row of rows) {
    console.log(`\n账号 ${row.account}`);
    if (row.error) {
      console.log(`  凭据不可用：${row.error}`);
      continue;
    }
    const j = row.data;
    const w = j.rate_limit?.primary_window || {};
    const used = w.used_percent;
    const totalTokens = TOKENS_PER_PERCENT * 100;
    console.log(`  套餐        ${j.plan_type}${j.rate_limit?.allowed ? '' : '（已封顶）'}`);
    console.log(`  已用        ${used}%（约 ${Math.round((used / 100) * totalTokens / 1000).toLocaleString()}k / ${totalTokens / 1e6}M token）`);
    console.log(`  窗口        ${(w.limit_window_seconds || 0) / 86400} 天，${fmtDuration(w.reset_after_seconds)}后重置`);
    console.log(`  重置券      ${j.rate_limit_reset_credits?.available_count ?? 0} 张`);
    const credits = j.credits || {};
    console.log(`  额外额度    ${credits.has_credits ? credits.balance : '无'}`);
  }
  console.log('');
})();
