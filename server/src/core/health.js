// provider+model 级别的健康状态：连续失败计数、冷却截止时间、最近错误
export class HealthStore {
  constructor({ cooldownErrorMs = 60000, cooldownAuthMs = 300000 } = {}) {
    this.map = new Map();
    this.cooldownErrorMs = cooldownErrorMs;
    this.cooldownAuthMs = cooldownAuthMs;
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
      });
    }
    return this.map.get(k);
  }

  recordSuccess(providerId, model) {
    const e = this.entry(providerId, model);
    e.consecutive_failures = 0;
    e.cooldown_until = 0;
    e.last_error = null;
    e.last_success_at = Date.now();
  }

  recordFailure(providerId, model, kind) {
    const e = this.entry(providerId, model);
    e.consecutive_failures += 1;
    e.last_error = kind;
    e.last_failure_at = Date.now();
    const base = kind === 'auth_failed' ? this.cooldownAuthMs : this.cooldownErrorMs;
    // 指数退避，上限 10 分钟
    const backoff = Math.min(base * Math.pow(2, Math.min(e.consecutive_failures - 1, 4)), 600000);
    e.cooldown_until = Date.now() + backoff;
  }

  isAvailable(providerId, model, now = Date.now()) {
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
      available: e.cooldown_until <= Date.now(),
    }));
  }
}
