#!/usr/bin/env node
// 重新生成 docs/项目索引.md、docs/接口规范.md 与 docs/_scan.json。
// 用法：npm run docs:index
// 说明：纯静态扫描（git ls-files + 正则），不连网、不解析 AST、零新增依赖。

import fs from 'node:fs';
import path from 'node:path';
import { execSync } from 'node:child_process';
import {
  ROOT, gitLsFiles, isCodeFile, readLines, headComment,
  extractSymbols, extractImports, extractRoutes, trailingRouteComment,
} from './docs-index/scan.mjs';
import { MODULE_PURPOSE } from './docs-index/file-purposes.mjs';
import { renderProjectIndex, renderApiSpec } from './docs-index/render.mjs';

function sh(cmd) { try { return execSync(cmd, { cwd: ROOT, encoding: 'utf8' }).trim(); } catch { return ''; } }

const commit = (() => { const h = sh('git rev-parse --short HEAD'); return h || 'unknown'; })();
const generatedAt = new Date().toISOString().slice(0, 10);

// ---------- 枚举文件 ----------
const allTracked = gitLsFiles();
const codeFiles = allTracked.filter(isCodeFile);

// 附带关键非代码文件也展示用途（不抽取符号）
const EXTRA_FILES = ['config.example.yaml', 'playwright.config.js', 'vendor/python_egress.py', 'package.json', 'README.md'];
const displayFiles = [...codeFiles];
for (const f of EXTRA_FILES) if (allTracked.includes(f) && !displayFiles.includes(f)) displayFiles.push(f);
displayFiles.sort();

// ---------- 逐文件扫描 ----------
const symbols = [];
const rawRoutes = [];
const importsByFile = [];
for (const rel of codeFiles) {
  const abs = path.join(ROOT, rel);
  let lines;
  try { lines = readLines(abs); } catch { continue; }
  symbols.push(...extractSymbols(rel, lines));
  importsByFile.push({ file: rel, imports: extractImports(rel, lines) });
  for (const r of extractRoutes(rel, lines)) {
    r.comment = trailingRouteComment(lines, r.line - 1);
    rawRoutes.push(r);
  }
}

// ---------- 路由补齐 fullPath 与分组 ----------
// Express 前缀声明（与 server/src/app.js 实际挂载保持一致）
const MOUNT = [
  { file: 'server/src/routes/v1.js', prefix: '/v1', group: 'v1' },
  { file: 'server/src/routes/admin.js', prefix: '/api', group: 'api' },
  { file: 'server/src/routes/catalog.js', prefix: '/api', group: 'api' },
  { file: 'server/src/routes/fingerprint.js', prefix: '/api', group: 'api' },
];
function groupAndFull(r) {
  if (r.file.startsWith('tests/')) { return { fullPath: r.path, group: 'test-mock' }; }
  const m = MOUNT.find((x) => x.file === r.file);
  if (m) return { fullPath: m.prefix + (r.path === '/' ? '' : r.path), group: m.group };
  if (r.file === 'server/src/app.js') return { fullPath: r.path, group: 'other' };
  return { fullPath: r.path, group: 'other' };
}
const routes = rawRoutes.map((r) => ({ ...r, ...groupAndFull(r) }));
// 排序：分组 → 路径 → 方法
const ORDER = { v1: 0, api: 1, other: 2, 'test-mock': 3 };
routes.sort((a, b) => ORDER[a.group] - ORDER[b.group] || a.fullPath.localeCompare(b.fullPath) || a.method.localeCompare(b.method));

// ---------- 模块聚合 ----------
function moduleOf(rel) {
  const parts = rel.split('/');
  if (parts.length === 1) return '根目录'; // package.json / README.md / playwright.config.js 等
  const cands = [
    parts.slice(0, 3).join('/'), // server/src/adapters, ui/src/pages, tests/e2e
    parts.slice(0, 2).join('/'), // server/src, ui/src, tests, scripts/hooks
    parts[0],                    // scripts, vendor, config
  ];
  for (const c of cands) if (MODULE_PURPOSE[c]) return c;
  return parts.slice(0, 2).join('/');
}
const moduleMap = new Map();
for (const f of displayFiles) {
  const m = moduleOf(f);
  if (!moduleMap.has(m)) moduleMap.set(m, []);
  moduleMap.get(m).push(f);
}
const modules = [...moduleMap.entries()]
  .sort((a, b) => a[0].localeCompare(b[0]))
  .map(([name, files]) => ({ name, purpose: MODULE_PURPOSE[name] || '（待补充）', files }));

// ---------- 目录树（两层） ----------
const treeSet = new Map();
for (const f of displayFiles) {
  const parts = f.split('/');
  let cur = treeSet;
  for (let i = 0; i < Math.min(parts.length - 1, 3); i++) {
    const p = parts.slice(0, i + 1).join('/');
    if (!cur.has(p)) cur.set(p, new Map());
    cur = cur.get(p);
  }
}
const tree = [];
(function walk(map, depth, prefix) {
  const keys = [...map.keys()].sort();
  for (const k of keys) {
    const name = k.split('/').pop() + '/';
    tree.push(`${'  '.repeat(depth)}${name}`);
    walk(map.get(k), depth + 1);
  }
})(treeSet, 0);

// ---------- 依赖关系（重点文件） ----------
const depHighlights = [];
for (const { file, imports } of importsByFile) {
  if (!/^server\/src\//.test(file)) continue;
  const local = imports.filter((s) => s.startsWith('.')).map((s) => `\`${s}\``).join(', ');
  if (local) depHighlights.push(`${file} → ${local}`);
}

// ---------- 写 _scan.json ----------
// root 写成占位符而不是绝对路径：这个文件入库，而绝对路径每台机器都不同
// （历史上曾提交过 D:\workspace\... 这样的本机路径），只会让每次生成都产生
// 无意义的 diff。没有任何代码读这个字段，它只是给人看的。
const scan = {
  root: '<repo-root>',
  commit,
  generated_at: generatedAt,
  file_count: codeFiles.length,
  route_count: routes.filter((r) => r.group !== 'test-mock').length,
  symbol_count: symbols.length,
  routes,
  symbols,
  imports: importsByFile.map(({ file, imports }) => ({ file, imports })),
};

fs.mkdirSync(path.join(ROOT, 'docs'), { recursive: true });
fs.writeFileSync(path.join(ROOT, 'docs', '_scan.json'), JSON.stringify(scan, null, 2));

const model = { meta: { commit, generatedAt }, files: displayFiles, symbols, routes, imports: importsByFile, modules, tree, depHighlights };
fs.writeFileSync(path.join(ROOT, 'docs', '项目索引.md'), renderProjectIndex(model));
fs.writeFileSync(path.join(ROOT, 'docs', '接口规范.md'), renderApiSpec(model));

console.log(`[docs-index] files=${codeFiles.length} symbols=${symbols.length} routes=${routes.length}`);
console.log('[docs-index] wrote docs/_scan.json, docs/项目索引.md, docs/接口规范.md');
