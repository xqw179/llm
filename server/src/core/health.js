// provider+model 级别的健康状态：连续失败计数、冷却截止时间、最近错误
export class HealthStore {
  constructor({ cooldownErrorMs = 60000, cooldownAuthMs = 300000, now = Date.now, ewmaAlpha = 0.2 } = {}) {
    this.map = new Map();
    this.cooldownErrorMs = cooldownErrorMs;
    this.cooldownAuthMs = cooldownAuthMs;
    this.now = now;
    this.ewmaAlpha = Math.min(1, Math.max(0.01, Number(ewmaAlpha) || 0.2));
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
  }

  recordFailure(providerId, model, kind, meta = {}) {
    const e = this.entry(providerId, model);
    const now = this.now();
    const durationMs = typeof meta === 'number' ? meta : Number(meta?.duration_ms ?? meta?.durationMs);
    e.consecutive_failures += 1;
    e.failures += 1;
    e.last_error = kind;
    e.last_failure_at = now;
    this._observeLatency(e, durationMs);
    const base = kind === 'auth_failed' ? this.cooldownAuthMs : this.cooldownErrorMs;
    // 指数退避，上限 10 分钟
    const backoff = Math.min(base * Math.pow(2, Math.min(e.consecutive_failures - 1, 4)), 600000);
    e.cooldown_until = now + backoff;
  }

  _observeLatency(e, durationMs) {
    if (!Number.isFinite(durationMs) || durationMs < 0) return;
    e.ewma_latency_ms = e.ewma_latency_ms == null
      ? durationMs
      : this.ewmaAlpha * durationMs + (1 - this.ewmaAlpha) * e.ewma_latency_ms;
  }

  recordSelection(providerId, model, at = this.now()) {
    const e = this.entry(providerId, model);
    e.selections += 1;
    e.last_selected_at = at;
  }

  stats(providerId, model) {
    const e = this.map.get(this.key(providerId, model));
    return e ? { ...e } : {
      provider_id: providerId, model, consecutive_failures: 0, cooldown_until: 0,
      successes: 0, failures: 0, ewma_latency_ms: null, selections: 0,
      last_success_at: null, last_failure_at: null, last_selected_at: null,
    };
  }

  isAvailable(providerId, model, now = this.now()) {
    const e = this.map.get(this.key(providerId, model));
    if (!e) return true;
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

  snapshot() {
    return [...this.map.values()].map((e) => ({
      ...e,
      available: e.cooldown_until <= this.now(),
    }));
  }
}
