import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

// 内存环形日志：绝不写 Authorization / api key / 上游凭据
export class LogRing {
  constructor(max = 500, {
    filePath = null,
    maxFileBytes = 10 * 1024 * 1024,
    retention = 5,
  } = {}) {
    this.max = max;
    this.filePath = typeof filePath === 'string' && filePath ? filePath : null;
    this.maxFileBytes = Math.max(1, Number(maxFileBytes) || 10 * 1024 * 1024);
    this.retention = Math.max(1, Math.floor(Number(retention) || 5));
    // 进程生命周期标识:seq 在重启后从 0 重新计数,前端拿着旧的重启后游标
    // 会漏掉一整批新日志(直到计数器再次超过旧值)。前端用 boot_id 变化
    // 检测重启并重置游标。
    this.bootId = crypto.randomUUID();
    this.items = [];
    // 自增序号：湖增拉取（after_seq）用，id 是 UUID 没法比较先后
    this.seq = 0;
  }

  add(entry) {
    const safeEntry = sanitizeEntry(entry);
    const item = {
      id: crypto.randomUUID(),
      seq: ++this.seq,
      at: new Date().toISOString(),
      ...safeEntry,
    };
    this._append(item);
    this.items.push(item);
    if (this.items.length > this.max) this.items.splice(0, this.items.length - this.max);
    return item;
  }

  list(limit = 200) {
    return this.items.slice(-limit).reverse();
  }

  // 返回 seq > afterSeq 的新条目，按时间正序，前端直接 append
  listSince(afterSeq) {
    return this.items.filter((x) => x.seq > afterSeq);
  }

  configure({ max, filePath, maxFileBytes, retention } = {}) {
    if (Number.isInteger(max) && max > 0) this.max = max;
    if (filePath !== undefined) this.filePath = typeof filePath === 'string' && filePath ? filePath : null;
    if (Number.isFinite(maxFileBytes) && maxFileBytes > 0) this.maxFileBytes = maxFileBytes;
    if (Number.isInteger(retention) && retention > 0) this.retention = retention;
    if (this.items.length > this.max) this.items.splice(0, this.items.length - this.max);
    this._pruneRotated();
  }

  status() {
    const out = {
      persistent: !!this.filePath,
      memory_entries: this.items.length,
      memory_limit: this.max,
      max_file_bytes: this.maxFileBytes,
      retention: this.retention,
      current_file_bytes: 0,
      rotated_files: 0,
      disk_free_bytes: null,
      disk_total_bytes: null,
      disk_warning: false,
    };
    if (!this.filePath) return out;
    try { out.current_file_bytes = fs.statSync(this.filePath).size; } catch { /* first write */ }
    for (let i = 1; i <= this.retention; i += 1) {
      try { if (fs.statSync(`${this.filePath}.${i}`).isFile()) out.rotated_files += 1; } catch { /* absent */ }
    }
    try {
      let probe = path.dirname(this.filePath);
      while (!fs.existsSync(probe) && path.dirname(probe) !== probe) probe = path.dirname(probe);
      const stat = fs.statfsSync(probe);
      out.disk_free_bytes = Number(stat.bavail) * Number(stat.bsize);
      out.disk_total_bytes = Number(stat.blocks) * Number(stat.bsize);
      out.disk_warning = out.disk_free_bytes < 512 * 1024 * 1024
        || (out.disk_total_bytes > 0 && out.disk_free_bytes / out.disk_total_bytes < 0.05);
    } catch { /* filesystem metrics are best effort */ }
    return out;
  }

  clear() {
    this.items = [];
    if (this.filePath) {
      try { fs.truncateSync(this.filePath, 0); } catch { /* best effort */ }
      for (let i = 1; i <= this.retention; i += 1) {
        try { fs.unlinkSync(`${this.filePath}.${i}`); } catch { /* best effort */ }
      }
    }
  }

  _append(item) {
    if (!this.filePath) return;
    try {
      fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
      const line = JSON.stringify(item) + '\n';
      let size = 0;
      try { size = fs.statSync(this.filePath).size; } catch { /* first write */ }
      if (size + Buffer.byteLength(line) > this.maxFileBytes && size > 0) this._rotate();
      fs.appendFileSync(this.filePath, line, 'utf8');
    } catch (err) {
      // Logging must never break a user request.
      console.warn(`[logger] 写盘失败: ${err.message}`);
    }
  }

  _rotate() {
    // Remove stale files from a previous, larger retention setting first.
    this._pruneRotated();
    for (let i = this.retention - 1; i >= 1; i -= 1) {
      const from = `${this.filePath}.${i}`;
      const to = `${this.filePath}.${i + 1}`;
      try { if (fs.existsSync(from)) fs.renameSync(from, to); } catch { /* best effort */ }
    }
    try { if (fs.existsSync(this.filePath)) fs.renameSync(this.filePath, `${this.filePath}.1`); } catch { /* best effort */ }
  }

  _pruneRotated() {
    if (!this.filePath) return;
    try {
      const base = path.basename(this.filePath);
      for (const name of fs.readdirSync(path.dirname(this.filePath))) {
        const match = name.match(new RegExp(`^${escapeRegExp(base)}\\.(\\d+)$`));
        if (match && Number(match[1]) > this.retention) fs.unlinkSync(path.join(path.dirname(this.filePath), name));
      }
    } catch { /* best effort */ }
  }
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// Keep the in-memory and JSONL stores safe even if a future call site passes a
// whole request object. Prompts and credentials are never persisted.
function sanitizeEntry(value, key = '') {
  if (/^(input|output|total|cache_(read|write))_tokens$/.test(key)) {
    return typeof value === 'number' && Number.isFinite(value) ? value : 0;
  }
  if (/(prompt|messages|contents|input_text|input_content|authorization|api[_-]?key|token|secret|cookie|password|credential|headers?)/i.test(key)) {
    return /prompt|messages|contents|input_text|input_content/i.test(key) ? '[omitted]' : '[redacted]';
  }
  if (Array.isArray(value)) return value.map((v) => sanitizeEntry(v, key));
  if (!value || typeof value !== 'object') return typeof value === 'string' ? redactSecrets(value) : value;
  const out = {};
  for (const [k, v] of Object.entries(value)) out[k] = sanitizeEntry(v, k);
  return out;
}

// 上游错误响应里常把收到的凭证回显出来（"invalid api key: sk-xxxx..."）。
// summarizeBody 对字符串以前只做截断，safeStringify 的键名脱敏只在传对象时
// 才生效，于是这类文本会原样进内存日志环并通过 /api/logs 展示在面板上 ——
// 和 LogRing 顶上"绝不写上游凭据"的承诺相违。这里按值的形状再脱一层。
const SECRET_PATTERNS = [
  /\b(sk|mg|pk|rk|api|key|tok)[-_][A-Za-z0-9_-]{12,}/gi, // sk-xxx / mg_xxx 这类前缀式 key
  /\bBearer\s+[A-Za-z0-9._~+/-]{12,}=*/gi,               // Authorization 头原文
  /\b[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, // JWT
];

export function redactSecrets(text) {
  if (typeof text !== 'string' || text === '') return text;
  let out = text;
  for (const re of SECRET_PATTERNS) out = out.replace(re, '[redacted]');
  return out;
}

// body 摘要：截断 + 去掉可能携带的秘密字段
export function summarizeBody(body, max = 800) {
  if (body == null) return null;
  let s = typeof body === 'string' ? body : safeStringify(body);
  if (!s) return null;
  s = redactSecrets(s);
  return s.length > max ? s.slice(0, max) + `…(${s.length} bytes)` : s;
}

function safeStringify(obj) {
  try {
    const clone = JSON.parse(JSON.stringify(obj, (k, v) => {
      if (/api[_-]?key|authorization|token/i.test(k)) return '[redacted]';
      return v;
    }));
    return JSON.stringify(clone);
  } catch {
    return String(obj).slice(0, 200);
  }
}
