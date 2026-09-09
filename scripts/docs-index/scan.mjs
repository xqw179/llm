// 静态扫描：从源码提取符号 / Express 路由 / import 关系。
// 不做 AST 解析（项目无 babel 依赖），用有界正则 + 逐行规则，保持零新增依赖。

import fs from 'node:fs';
import path from 'node:path';
import { execSync } from 'node:child_process';

export const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..', '..');
const SCAN_EXT = new Set(['.js', '.jsx', '.mjs', '.cjs']);

export function gitLsFiles() {
  const out = execSync('git ls-files', { cwd: ROOT, encoding: 'utf8' });
  return out.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
}

export function isCodeFile(rel) {
  if (!SCAN_EXT.has(path.posix.extname(rel))) return false;
  if (rel.includes('node_modules/') || rel.includes('dist/')) return false;
  return /^(server|ui|tests|scripts)\//.test(rel) || /^ui\/vite\.config\.js$/.test(rel);
}

export function readLines(absPath) {
  return fs.readFileSync(absPath, 'utf8').split(/\r?\n/);
}

// 提取文件顶部注释（前 30 行内、跳过 import 后的连续 // 块），作为兜底描述
export function headComment(lines) {
  const buf = [];
  let started = false;
  for (let i = 0; i < Math.min(lines.length, 40); i++) {
    const t = lines[i].trim();
    if (t.startsWith('//')) { buf.push(t.replace(/^\/\/\s?/, '')); started = true; continue; }
    if (started && (t === '' )) { if (buf.length) break; continue; }
    if (t.startsWith('import ') || t === '') { if (!started) continue; break; }
    if (started) break;
    if (t.startsWith("'use strict'") || t.startsWith('#!')) continue;
    break;
  }
  const text = buf.join(' ').replace(/\s+/g, ' ').trim();
  return text.length > 3 ? text : '';
}

const EXPORT_FN = /^export\s+(?:async\s+)?function\s+([A-Za-z_$][\w$]*)\s*\(([^)]*)\)/;
const EXPORT_CLASS = /^export\s+class\s+([A-Za-z_$][\w$]*)/;
const EXPORT_CONST = /^export\s+const\s+([A-Za-z_$][\w$]*)\s*=/;
const LOCAL_FN = /^(?:async\s+)?function\s+([A-Za-z_$][\w$]*)\s*\(([^)]*)\)/;
const LOCAL_CONST_FN = /^(?:const|let)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?\(([^)]*)\)\s*=>/;

export function extractSymbols(rel, lines) {
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    const s = lines[i];
    if (/^\s/.test(s)) continue; // 只看顶格声明，过滤函数体内的内部函数
    let m;
    if ((m = EXPORT_FN.exec(s))) out.push({ file: rel, line: i + 1, name: m[1], kind: 'function', params: squash(m[2]), exported: true });
    else if ((m = EXPORT_CLASS.exec(s))) out.push({ file: rel, line: i + 1, name: m[1], kind: 'class', params: '', exported: true });
    else if ((m = EXPORT_CONST.exec(s))) out.push({ file: rel, line: i + 1, name: m[1], kind: 'const', params: '', exported: true });
    else if ((m = LOCAL_FN.exec(s))) out.push({ file: rel, line: i + 1, name: m[1], kind: 'function', params: squash(m[2]), exported: false });
    else if ((m = LOCAL_CONST_FN.exec(s))) out.push({ file: rel, line: i + 1, name: m[1], kind: 'function', params: squash(m[2]), exported: false });
  }
  return out;
}

function squash(params) {
  const p = params.replace(/\s+/g, ' ').trim();
  return p.length > 60 ? p.slice(0, 57) + '...' : p;
}

const IMPORT_RE = /^import\s+(?:[\w${}*,\s]+\s+from\s+)?['"]([^'"]+)['"]/;

export function extractImports(rel, lines) {
  const out = [];
  for (const s of lines) {
    const m = IMPORT_RE.exec(s.trim());
    if (m) out.push(m[1]);
  }
  return out;
}

const ROUTE_RE = /\b(router|app)\.(get|post|put|delete|patch)\(\s*(['"`])([^'"`]+)\3/;
const PARAM_RE = /:([A-Za-z_][\w]*)/g;
const LEGIT_PATH = /^\/|^https?:/;

// 仅提取真实路由：路径以 / 开头（排除 Content-Type headers.get('content-type') 这种）
export function extractRoutes(rel, lines) {
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    const m = ROUTE_RE.exec(lines[i]);
    if (!m) continue;
    const raw = m[4];
    if (!LEGIT_PATH.test(raw)) continue; // 剔除 headers.get('content-type')、healthMap.get(`${...}`) 之类
    out.push({
      file: rel,
      line: i + 1,
      method: m[2].toUpperCase(),
      path: raw,
      params: [...raw.matchAll(PARAM_RE)].map((x) => x[1]),
      source: lines[i].trim().slice(0, 120),
    });
  }
  return out;
}

// 从路由定义行向上找最近一行 // 注释，作为端点行内描述
export function trailingRouteComment(lines, lineIdx) {
  for (let i = lineIdx - 1; i >= Math.max(0, lineIdx - 3); i--) {
    const t = lines[i].trim();
    if (t.startsWith('//') && t.length > 4) return t.replace(/^\/\/\s?/, '').trim();
    if (t === '' || t.startsWith('router.') || t.startsWith('app.')) continue;
    break;
  }
  return '';
}

export function resolveImport(fromRel, spec) {
  if (!spec.startsWith('.')) return null; // 外部包单独列
  const base = path.posix.dirname(fromRel);
  let p = path.posix.normalize(path.posix.join(base, spec));
  return p;
}

export function countLines(rel) {
  try { return readLines(path.join(ROOT, rel)).length; } catch { return 0; }
}
