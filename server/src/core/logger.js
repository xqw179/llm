import crypto from 'node:crypto';

// 内存环形日志：绝不写 Authorization / api key / 上游凭据
export class LogRing {
  constructor(max = 500) {
    this.max = max;
    this.items = [];
  }

  add(entry) {
    const item = {
      id: crypto.randomUUID(),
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

  clear() {
    this.items = [];
  }
}

// body 摘要：截断 + 去掉可能携带的秘密字段
export function summarizeBody(body, max = 800) {
  if (body == null) return null;
  let s = typeof body === 'string' ? body : safeStringify(body);
  if (!s) return null;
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
