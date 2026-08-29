import crypto from 'node:crypto';

// 内存环形日志：绝不写 Authorization / api key / 上游凭据
export class LogRing {
  constructor(max = 500) {
    this.max = max;
    // 进程生命周期标识:seq 在重启后从 0 重新计数,前端拿着旧的重启后游标
    // 会漏掉一整批新日志(直到计数器再次超过旧值)。前端用 boot_id 变化
    // 检测重启并重置游标。
    this.bootId = crypto.randomUUID();
    this.items = [];
    // 自增序号：湖增拉取（after_seq）用，id 是 UUID 没法比较先后
    this.seq = 0;
  }

  add(entry) {
    const item = {
      id: crypto.randomUUID(),
      seq: ++this.seq,
      at: new Date().toISOString(),
      ...entry,
    };
    if (item.api_key) item.api_key = '[redacted]';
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

  clear() {
    this.items = [];
  }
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
