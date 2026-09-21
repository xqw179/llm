// provider+model 级别的健康状态：连续失败计数、冷却截止时间、最近错误
export class HealthStore {
  constructor({
    cooldownErrorMs = 60000, cooldownAuthMs = 300000, now = Date.now,
    ewmaAlpha = 0.2, failureThreshold = 3,
  } = {}) {
    this.map = new Map();
    this.cooldownErrorMs = cooldownErrorMs;
    this.cooldownAuthMs = cooldownAuthMs;
    this.now = now;
    this.ewmaAlpha = Math.min(1, Math.max(0.01, Number(ewmaAlpha) || 0.2));
    // 连续失败多少次才进入冷却。单次偶发抖动（5xx/超时/网络错误）只计数不冷却，
    // 避免一个健康 provider 被一次抖动踢出候选。成功一次即清零计数。
    this.failureThreshold = Math.max(1, Math.floor(Number(failureThreshold) || 3));
  }

  key(providerId, model) {
    return `${providerId}::${model}`;
  }

  entry(providerId, model) {
    const k = this.key(providerId, model);
    if (!this.map.has(k)) {
      this.map.set(k, {
        provider_id: providerId,
        model,
        consecutive_failures: 0,
        cooldown_until: 0,
        last_error: null,
        last_success_at: null,
        last_failure_at: null,
        successes: 0,
        failures: 0,
        ewma_latency_ms: null,
        // 只记录数值型、非负的上游 usage.cost；不保存请求内容或凭据。
        cost_samples: 0,
        total_cost_usd: 0,
        ewma_cost_usd: null,
        last_cost_usd: null,
        selections: 0,
        last_selected_at: null,
      });
    }
    return this.map.get(k);
  }

  recordSuccess(providerId, model, meta = {}) {
    const e = this.entry(providerId, model);
    const now = this.now();
    const durationMs = typeof meta === 'number' ? meta : Number(meta?.duration_ms ?? meta?.durationMs);
    e.consecutive_failures = 0;
    e.cooldown_until = 0;
    e.last_error = null;
    e.last_success_at = now;
    e.successes += 1;
    this._observeLatency(e, durationMs);
    this._observeCost(e, meta && typeof meta === 'object' ? (meta.cost_usd ?? meta.cost) : null);
  }

  // cooldownDisabled 由调用方从路由条目配置传入（router 在记录失败时
  // 已经能拿到 route 对象）。豁免时仍累计失败计数用于观测，只是不置
  // 冷却截止时间——用户明确要「先观察，不自动切走」。
  recordFailure(providerId, model, kind, meta = {}, cooldownDisabled = false) {
    const e = this.entry(providerId, model);
    const now = this.now();
    const durationMs = typeof meta === 'number' ? meta : Number(meta?.duration_ms ?? meta?.durationMs);
    e.consecutive_failures += 1;
    e.failures += 1;
    e.last_error = kind;
    e.last_failure_at = now;
    this._observeLatency(e, durationMs);
    // grace 期内只累计失败次数，不进入冷却：一次偶发抖动不该把健康 provider
    // 踢出候选。达到阈值才开始冷却，之后每次失败仍按指数退避延长。
    if (e.consecutive_failures < this.failureThreshold) return;
    if (cooldownDisabled) return; // 计数照记，但不冷却
    const base = kind === 'auth_failed' ? this.cooldownAuthMs : this.cooldownErrorMs;
    // 阈值之上的第 1 次失败算 base，之后每次翻倍，上限 10 分钟
    const over = e.consecutive_failures - this.failureThreshold + 1;
    const backoff = Math.min(base * Math.pow(2, Math.min(over - 1, 4)), 600000);
    e.cooldown_until = now + backoff;
  }

  _observeLatency(e, durationMs) {
    if (!Number.isFinite(durationMs) || durationMs < 0) return;
    e.ewma_latency_ms = e.ewma_latency_ms == null
      ? durationMs
      : this.ewmaAlpha * durationMs + (1 - this.ewmaAlpha) * e.ewma_latency_ms;
  }

  _observeCost(e, cost) {
    const value = Number(cost);
    if (!Number.isFinite(value) || value < 0) return;
    e.cost_samples += 1;
    // 成本是美元小数；固定到 12 位，避免 0.1 + 0.2 之类的二进制尾差
    // 逐请求累积后污染 cost profile 的排序和管理面板显示。
    e.total_cost_usd = Math.round((e.total_cost_usd + value) * 1e12) / 1e12;
    e.last_cost_usd = value;
    e.ewma_cost_usd = e.ewma_cost_usd == null
      ? value : Math.round((this.ewmaAlpha * value + (1 - this.ewmaAlpha) * e.ewma_cost_usd) * 1e12) / 1e12;
  }

  recordSelection(providerId, model, at = this.now()) {
    const e = this.entry(providerId, model);
    e.selections += 1;
    e.last_selected_at = at;
  }

  selectionCount(model) {
    let total = 0;
    for (const e of this.map.values()) if (e.model === model) total += Number(e.selections) || 0;
    return total;
  }

  stats(providerId, model) {
    const e = this.map.get(this.key(providerId, model));
    return e ? { ...e } : {
      provider_id: providerId, model, consecutive_failures: 0, cooldown_until: 0,
      successes: 0, failures: 0, ewma_latency_ms: null, selections: 0,
      cost_samples: 0, total_cost_usd: 0, ewma_cost_usd: null, last_cost_usd: null,
      last_success_at: null, last_failure_at: null, last_selected_at: null,
    };
  }

  isAvailable(providerId, model, now = this.now()) {
    const e = this.map.get(this.key(providerId, model));
    if (!e) return true;
    // 手动豁免冷却的条目始终算可用：用户明确要它留在候选里
    if (e.cooldown_disabled === true) return true;
    return e.cooldown_until <= now;
  }

  // 冷却截止时间戳；从未记录过失败的返回 0（等价于"立刻可用"）。
  // router 在全部候选都冷却中时用它挑"最快能恢复"的那一个。
  cooldownUntil(providerId, model) {
    return this.map.get(this.key(providerId, model))?.cooldown_until ?? 0;
  }

  reset(providerId, model) {
    if (providerId && model) this.map.delete(this.key(providerId, model));
    else if (providerId) {
      for (const k of [...this.map.keys()]) if (k.startsWith(providerId + '::')) this.map.delete(k);
    } else this.map.clear();
  }

  // grace 期内（失败未达阈值）仍算可用，但前端要能区分「健康」和「在积累失败」
  state(e, now = this.now()) {
    if (e.cooldown_until > now) return 'cooling';
    if (e.consecutive_failures > 0) return 'degraded';
    return 'ok';
  }

  // 豁免中的条目即使失败累积也不冷却，快照里标出来让前端显示「豁免中」
  markCooldownDisabled(providerId, model, disabled) {
    const e = this.entry(providerId, model);
    e.cooldown_disabled = !!disabled;
  }

  isCooldownDisabled(providerId, model) {
    return this.map.get(this.key(providerId, model))?.cooldown_disabled === true;
  }

  isCooldownDisabled(providerId, model) {
    return this.map.get(this.key(providerId, model))?.cooldown_disabled === true;
  }

  snapshot() {
    const now = this.now();
    return [...this.map.values()].map((e) => ({
      ...e,
      available: e.cooldown_until <= now,
      state: this.state(e, now),
      failure_threshold: this.failureThreshold,
    }));
  }

  // 路由条目的豁免开关写入后，相关 health 条目要同步标记，
  // 否则已经累积失败的条目不会立刻反映「现在豁免了」
  applyRouteCooldownFlag(providerId, model, disabled) {
    this.markCooldownDisabled(providerId, model, disabled);
  }
}
