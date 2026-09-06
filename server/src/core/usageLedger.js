import fs from 'node:fs';
import path from 'node:path';

// Token 用量总账：网关侧按 模型×provider×下游agent 永久累计的成功请求用量。
// 与内存环形日志（LogRing，重启即清、条目会滚出窗口）不同，这里的数据
// 落盘保存、跨重启累加，是观测页 Token 用量卡的数据源。
//
// 口径：只累计 final_status=200 的成功请求；input 含缓存命中（cache_read 是
// 其子集）；上游没报 usage 的成功请求只计调用次数，token 记 0。
// 只写非敏感数字与模型/provider/agent 名，没有任何请求内容或凭据。

const FLUSH_DEBOUNCE_MS = 2000;

// 下游客户端识别：从 User-Agent 猜"是谁在用网关"。返回值会进日志和总账，
// 用于在面板上区分 Codex CLI / ZCode / 脚本 / 浏览器等下游。
// 猜不出就 unknown——宁可保守也不编造。
export function classifyAgent(userAgent) {
  const ua = String(userAgent || '').toLowerCase();
  if (!ua) return 'unknown';
  if (ua.includes('codex')) return 'codex';
  if (ua.includes('claude')) return 'claude-code';
  if (ua.includes('zcode') || ua.includes('zai')) return 'zcode';
  if (ua.includes('openai')) return 'openai-sdk';
  if (ua.includes('anthropic')) return 'anthropic-sdk';
  if (ua.includes('mozilla') || ua.includes('chrome') || ua.includes('safari') || ua.includes('firefox') || ua.includes('edge')) return 'browser';
  if (ua.startsWith('curl')) return 'curl';
  if (ua.includes('python')) return 'python';
  if (ua.includes('node')) return 'node';
  return 'other';
}

export class UsageLedger {
  constructor(filePath, { now = Date.now } = {}) {
    this.filePath = filePath;
    this.now = now;
    this.groups = new Map(); // key: model::provider_id::agent
    this.days = new Map(); // UTC date -> aggregate counters
    this.dailyEstimated = false; // v2 账本只能把历史累计估算到最后活跃日
    this.dirty = false;
    this.flushTimer = null;
    this._load();
  }

  _load() {
    try {
      const raw = JSON.parse(fs.readFileSync(this.filePath, 'utf8'));
      for (const g of Array.isArray(raw.groups) ? raw.groups : []) {
        if (!g || typeof g !== 'object') continue;
        const model = String(g.model || '-');
        const providerId = String(g.provider_id || '-');
        const agent = String(g.agent || 'unknown');
        const key = `${model}::${providerId}::${agent}`;
        // 单调字段只收非负数字，防手改文件塞进脏数据
        this.groups.set(key, {
          key, model, provider_id: providerId, agent,
          calls: Math.max(0, Number(g.calls) || 0),
          input_tokens: Math.max(0, Number(g.input_tokens) || 0),
          output_tokens: Math.max(0, Number(g.output_tokens) || 0),
          cache_read_tokens: Math.max(0, Number(g.cache_read_tokens) || 0),
          cache_write_tokens: Math.max(0, Number(g.cache_write_tokens) || 0),
          cost_usd: Math.max(0, Number(g.cost_usd ?? g.cost) || 0),
          updated_at: String(g.updated_at || ''),
        });
      }
      const persistedDays = raw.days || raw.daily;
      if (Array.isArray(persistedDays)) {
        for (const d of persistedDays) this._loadDay(d?.date || d?.day, d);
        this.dailyEstimated = raw.daily_estimated === true;
      } else if (raw.version == null || raw.version < 3) {
        // Version 2 did not track days. Preserve its totals in the last-seen day;
        // this is deliberately a compatibility estimate, not reconstructed history.
        for (const g of this.groups.values()) {
          const date = String(g.updated_at || '').slice(0, 10);
          if (/^\d{4}-\d{2}-\d{2}$/.test(date)) this._addDay(date, g);
        }
        this.dailyEstimated = this.groups.size > 0;
      }
    } catch {
      // 首次启动没有文件 / 文件损坏：从零开始。损坏时旧文件由下次 flush 以
      // 当前内存态重建（内容已不可恢复，但总账本来只承诺"从此刻起不再丢"）。
    }
  }

  _loadDay(date, value = {}) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(date || ''))) return;
    const d = String(date);
    this.days.set(d, {
      date: d,
      calls: Math.max(0, Number(value.calls) || 0),
      input_tokens: Math.max(0, Number(value.input_tokens) || 0),
      output_tokens: Math.max(0, Number(value.output_tokens) || 0),
      cache_read_tokens: Math.max(0, Number(value.cache_read_tokens) || 0),
      cache_write_tokens: Math.max(0, Number(value.cache_write_tokens) || 0),
      cost_usd: Math.max(0, Number(value.cost_usd ?? value.cost) || 0),
    });
  }

  _addDay(date, value) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(date || ''))) return;
    if (!this.days.has(date)) this._loadDay(date);
    const d = this.days.get(date);
    for (const field of ['calls', 'input_tokens', 'output_tokens', 'cache_read_tokens', 'cache_write_tokens', 'cost_usd']) {
      d[field] += Math.max(0, Number(value?.[field]) || 0);
    }
  }

  // 记一笔成功请求。usage 取 canonical 口径 { input, output, cache_read, cache_write }，
  // 数值缺失/非数字按 0 处理。
  record(model, providerId, agent, usage, { at, cost, cost_usd } = {}) {
    const m = String(model || '-');
    const p = String(providerId || '-');
    const a = String(agent || 'unknown');
    const key = `${m}::${p}::${a}`;
    if (!this.groups.has(key)) {
      this.groups.set(key, {
        key, model: m, provider_id: p, agent: a,
        calls: 0,
        input_tokens: 0,
        output_tokens: 0,
        cache_read_tokens: 0,
        cache_write_tokens: 0,
        cost_usd: 0,
        updated_at: '',
      });
    }
    const g = this.groups.get(key);
    g.calls += 1;
    const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
    g.input_tokens += num(usage?.input);
    g.output_tokens += num(usage?.output);
    g.cache_read_tokens += num(usage?.cache_read);
    g.cache_write_tokens += num(usage?.cache_write);
    const requestCost = num(cost_usd ?? cost ?? usage?.cost);
    g.cost_usd += requestCost;
    g.updated_at = new Date(at ?? this.now()).toISOString();
    this._addDay(g.updated_at.slice(0, 10), {
      calls: 1,
      input_tokens: num(usage?.input), output_tokens: num(usage?.output),
      cache_read_tokens: num(usage?.cache_read), cache_write_tokens: num(usage?.cache_write),
      cost_usd: requestCost,
    });
    this.dirty = true;
    this._scheduleFlush();
  }

  // 面板数据：groups 按 模型×provider×agent；另给一份按 agent 汇总的视图。
  // sinceMs：只统计该毫秒时间戳之后（含）有调用的组——每组最后调用时间记在
  // updated_at（ISO 字符串），落盘恢复后依然可按窗口过滤。组级别精度：窗口外
  // 的整组剔除、窗口内的整组计入，不拆分单次调用（总账只存累计值，拆不开）。
  // 不传或非法则返回全量，行为与旧版一致。
  snapshot(sinceMs) {
    const since = Number.isFinite(sinceMs) ? sinceMs : null;
    let groups = [...this.groups.values()].map((g) => ({
      ...g,
      // 与 totals 使用同一口径：cache_read 是 input_tokens 的子集。
      // 组明细此前没有这个字段，观测页只能显示 "-"。
      cache_hit_rate: g.input_tokens > 0 ? g.cache_read_tokens / g.input_tokens : null,
      cost_usd: g.cost_usd,
    }));
    if (since != null) {
      groups = groups.filter((g) => {
        const t = Date.parse(g.updated_at);
        return Number.isFinite(t) && t >= since;
      });
    }
    const agentMap = new Map();
    for (const g of groups) {
      if (!agentMap.has(g.agent)) {
        agentMap.set(g.agent, { agent: g.agent, calls: 0, input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cost_usd: 0 });
      }
      const a = agentMap.get(g.agent);
      a.calls += g.calls;
      a.input_tokens += g.input_tokens;
      a.output_tokens += g.output_tokens;
      a.cache_read_tokens += g.cache_read_tokens;
      a.cost_usd += g.cost_usd;
    }
    const totals = groups.reduce(
      (acc, g) => ({
        calls: acc.calls + g.calls,
        input_tokens: acc.input_tokens + g.input_tokens,
        output_tokens: acc.output_tokens + g.output_tokens,
        cache_read_tokens: acc.cache_read_tokens + g.cache_read_tokens,
        cost_usd: acc.cost_usd + g.cost_usd,
      }),
      { calls: 0, input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cost_usd: 0 },
    );
    totals.cache_hit_rate = totals.input_tokens > 0 ? totals.cache_read_tokens / totals.input_tokens : null;
    const byAgent = [...agentMap.values()].sort((a, b) => b.calls - a.calls || a.agent.localeCompare(b.agent));
    groups.sort((a, b) => b.calls - a.calls || a.model.localeCompare(b.model) || a.provider_id.localeCompare(b.provider_id) || a.agent.localeCompare(b.agent));
    const days = [...this.days.values()]
      .filter((d) => since == null || Date.parse(`${d.date}T23:59:59.999Z`) >= since)
      .map((d) => ({ ...d }))
      .sort((a, b) => b.date.localeCompare(a.date));
    const periodTotals = days.reduce(
      (acc, d) => {
        for (const field of ['calls', 'input_tokens', 'output_tokens', 'cache_read_tokens', 'cache_write_tokens', 'cost_usd']) {
          acc[field] += Number(d[field]) || 0;
        }
        return acc;
      },
      { calls: 0, input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0, cost_usd: 0 },
    );
    periodTotals.cache_hit_rate = periodTotals.input_tokens > 0
      ? periodTotals.cache_read_tokens / periodTotals.input_tokens
      : null;
    return {
      totals, period_totals: periodTotals, period_estimated: this.dailyEstimated,
      groups, by_agent: byAgent, days, by_day: days,
    };
  }

  clear() {
    this.groups = new Map();
    this.days = new Map();
    this.dailyEstimated = false;
    this.dirty = true;
    this._flushNow();
  }

  // 节流写盘：请求风暴下不会每笔都碰磁盘；进程被强杀最多丢最后 2 秒的增量，
  // 对"总账"用途完全可接受。unref 保证不阻止进程退出。
  _scheduleFlush() {
    if (this.flushTimer) return;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      this._flushNow();
    }, FLUSH_DEBOUNCE_MS);
    this.flushTimer.unref?.();
  }

  _flushNow() {
    if (this.flushTimer) { clearTimeout(this.flushTimer); this.flushTimer = null; }
    if (!this.dirty) return;
    this.dirty = false;
    try {
      fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
      const tmp = `${this.filePath}.tmp`;
      // 先写临时文件再 rename，避免写一半被读到/断电产生半截 JSON
      fs.writeFileSync(tmp, JSON.stringify({
        version: 3,
        daily_estimated: this.dailyEstimated,
        groups: [...this.groups.values()],
        days: [...this.days.values()],
      }, null, 2));
      fs.renameSync(tmp, this.filePath);
    } catch (err) {
      // 落盘失败不阻断请求路径，内存态仍在，下笔请求会再尝试
      console.warn(`[usage-ledger] 写盘失败: ${err.message}`);
      this.dirty = true;
    }
  }

  // 测试与优雅退出用：立即刷盘
  flush() {
    this._flushNow();
  }
}
