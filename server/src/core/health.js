// provider+model 级别的健康状态：连续失败计数、冷却截止时间、最近错误
import fs from 'node:fs';
import path from 'node:path';

const HEALTH_FILE_FORMAT = 'llm-local-health-v1';
// 只恢复这些字段：磁盘文件可能被手工改过或被旧版本写入，逐字段挑比整体
// 展开安全——展开会把未知字段带进运行态，也会让 NaN/字符串污染打分。
const NUMERIC_FIELDS = [
  'consecutive_failures', 'cooldown_until', 'successes', 'failures',
  'ewma_latency_ms', 'cost_samples', 'total_cost_usd', 'ewma_cost_usd',
  'last_cost_usd', 'selections', 'last_success_at', 'last_failure_at', 'last_selected_at',
];
const PROVIDER_NUMERIC_FIELDS = [
  'auth_failures', 'quarantine_until', 'last_auth_failure_at', 'last_auth_success_at',
];

// upstream：条目设了 upstream_model 且与网关模型 ID 不同时记下来，健康度据此区分
// 同一站点的多个条目；其余条目为 null。
function normalizedUpstream(model, upstream) {
  if (typeof upstream !== 'string') return null;
  const value = upstream.trim();
  return value && value !== model ? value : null;
}

function blankEntry(providerId, model, upstream = null) {
  const upstreamModel = normalizedUpstream(model, upstream);
  return {
    provider_id: providerId,
    model,
    ...(upstreamModel ? { upstream_model: upstreamModel } : {}),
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
  };
}

function blankProviderEntry(providerId) {
  return {
    provider_id: providerId,
    auth_failures: 0,
    quarantine_until: 0,
    last_auth_error: null,
    last_auth_failure_at: null,
    last_auth_success_at: null,
  };
}

export class HealthStore {
  constructor({
    cooldownErrorMs = 60000, cooldownAuthMs = 300000, now = Date.now,
    ewmaAlpha = 0.2, failureThreshold = 3,
    // provider 级鉴权熔断：key 失效是确定性的，重试只会白白打穿。第一次先按
    // cooldownAuthMs 短冷却（上游偶尔会用 403 表达 WAF/限流，别一棒子打死），
    // 第二次起升到 providerAuthCooldownMs 并指数翻倍，上限 providerAuthMaxMs。
    providerAuthCooldownMs = 30 * 60 * 1000,
    providerAuthMaxMs = 6 * 60 * 60 * 1000,
    // 健康/冷却落盘路径。为空表示纯内存（测试默认）。重启后仍能知道「哪个
    // provider 昨天一直在挂」比冷启动清零更有用，否则事故一重启就断档。
    persistPath = null, persistMaxAgeMs = 7 * 24 * 60 * 60 * 1000, persistDebounceMs = 2000,
  } = {}) {
    this.map = new Map();
    // 按 provider 汇总的鉴权熔断，与 (provider, model) 的健康度分开放：
    // 一个 key 作废会让该 provider 下所有模型同时 401/403，按模型记账等于
    // 让 N 个模型各踩一次坑；按 provider 记账只需撞一次就整体停摆。
    this.providerMap = new Map();
    this.cooldownErrorMs = cooldownErrorMs;
    this.cooldownAuthMs = cooldownAuthMs;
    this.providerAuthCooldownMs = Math.max(1000, Number(providerAuthCooldownMs) || 30 * 60 * 1000);
    this.providerAuthMaxMs = Math.max(this.providerAuthCooldownMs, Number(providerAuthMaxMs) || 6 * 60 * 60 * 1000);
    this.now = now;
    this.ewmaAlpha = Math.min(1, Math.max(0.01, Number(ewmaAlpha) || 0.2));
    // 连续失败多少次才进入冷却。单次偶发抖动（5xx/超时/网络错误）只计数不冷却，
    // 避免一个健康 provider 被一次抖动踢出候选。成功一次即清零计数。
    this.failureThreshold = Math.max(1, Math.floor(Number(failureThreshold) || 3));
    this.persistPath = persistPath || null;
    this.persistMaxAgeMs = Math.max(60000, Number(persistMaxAgeMs) || 7 * 24 * 60 * 60 * 1000);
    this.persistDebounceMs = Math.max(0, Number(persistDebounceMs) || 0);
    this._persistTimer = null;
    this._persistWarned = false;
  }

  // 同一条路由里同一个站点可以挂多个上游模型，它们的冷却必须各自独立：hy4flash
  // 被限流不该让同站点的 deepseek 一起被跳过。所以设了 upstream_model 的条目 key
  // 多一段上游模型名；没设的保持 provider::model，落盘历史零迁移。
  key(providerId, model, upstream = null) {
    const upstreamModel = normalizedUpstream(model, upstream);
    return upstreamModel ? `${providerId}::${model}::${upstreamModel}` : `${providerId}::${model}`;
  }

  entry(providerId, model, upstream = null) {
    const k = this.key(providerId, model, upstream);
    if (!this.map.has(k)) this.map.set(k, blankEntry(providerId, model, upstream));
    return this.map.get(k);
  }

  // ===== provider 级鉴权熔断 =====
  providerEntry(providerId) {
    if (!this.providerMap.has(providerId)) this.providerMap.set(providerId, blankProviderEntry(providerId));
    return this.providerMap.get(providerId);
  }

  // 鉴权失败按 provider 累计。**第一次只计数不熔断**：上游常用 403 表达
  // WAF 拦截或权限策略，一棒子打死会把健康渠道误停 5 分钟。连续第二次才
  // 视为凭据确认失效，此时按 cooldownAuthMs 起步、之后升到
  // providerAuthCooldownMs 指数翻倍（上限 providerAuthMaxMs）。
  recordProviderAuthFailure(providerId, kind = 'auth_failed') {
    const p = this.providerEntry(providerId);
    const now = this.now();
    p.auth_failures += 1;
    p.last_auth_error = kind;
    p.last_auth_failure_at = now;
    if (p.auth_failures < 2) {
      this.schedulePersist();
      return { provider_id: providerId, auth_failures: p.auth_failures, quarantined: false, quarantine_until: 0 };
    }
    const base = p.auth_failures === 2 ? this.cooldownAuthMs : this.providerAuthCooldownMs;
    // 第 2 次 = base，第 3 次起每多一次翻倍，直到上限
    const over = Math.max(0, p.auth_failures - 3);
    const backoff = Math.min(base * Math.pow(2, Math.min(over, 5)), this.providerAuthMaxMs);
    p.quarantine_until = now + backoff;
    this.schedulePersist();
    return { provider_id: providerId, auth_failures: p.auth_failures, quarantined: true,
      quarantine_until: p.quarantine_until, backoff_ms: backoff };
  }

  clearProviderAuth(providerId) {
    const p = this.providerMap.get(providerId);
    if (!p) return false;
    const had = p.auth_failures > 0 || p.quarantine_until > 0 || p.last_auth_error != null;
    if (!had) return false;
    p.auth_failures = 0;
    p.quarantine_until = 0;
    p.last_auth_error = null;
    p.last_auth_success_at = this.now();
    this.schedulePersist();
    return true;
  }

  // provider 是否因鉴权被整体熔断。到期后自动放行一次试探，失败会立刻以
  // 双倍退避重新熔断——这是标准断路器语义，不需要额外的半开计数。
  isProviderBlocked(providerId, now = this.now()) {
    const p = this.providerMap.get(providerId);
    if (!p) return false;
    return p.quarantine_until > 0 && p.quarantine_until > now;
  }

  providerQuarantineUntil(providerId) {
    return this.providerMap.get(providerId)?.quarantine_until ?? 0;
  }

  providerSnapshot(now = this.now()) {
    return [...this.providerMap.values()].map((p) => ({
      ...p,
      blocked: p.quarantine_until > 0 && p.quarantine_until > now,
      remaining_ms: p.quarantine_until > now ? p.quarantine_until - now : 0,
    }));
  }

  recordSuccess(providerId, model, meta = {}, upstream = null) {
    const e = this.entry(providerId, model, upstream);
    const now = this.now();
    const durationMs = typeof meta === 'number' ? meta : Number(meta?.duration_ms ?? meta?.durationMs);
    e.consecutive_failures = 0;
    e.cooldown_until = 0;
    e.last_error = null;
    e.last_success_at = now;
    e.successes += 1;
    this._observeLatency(e, durationMs);
    this._observeCost(e, meta && typeof meta === 'object' ? (meta.cost_usd ?? meta.cost) : null);
    // 任意模型成功即证明该 provider 的凭据仍然有效，解除 provider 级熔断。
    this.clearProviderAuth(providerId);
    this.schedulePersist();
  }

  // cooldownDisabled 由调用方从路由条目配置传入（router 在记录失败时
  // 已经能拿到 route 对象）。豁免时仍累计失败计数用于观测，只是不置
  // 冷却截止时间——用户明确要「先观察，不自动切走」。
  recordFailure(providerId, model, kind, meta = {}, cooldownDisabled = false, upstream = null) {
    const e = this.entry(providerId, model, upstream);
    const now = this.now();
    const durationMs = typeof meta === 'number' ? meta : Number(meta?.duration_ms ?? meta?.durationMs);
    e.consecutive_failures += 1;
    e.failures += 1;
    e.last_error = kind;
    e.last_failure_at = now;
    this._observeLatency(e, durationMs);
    // grace 期内只累计失败次数，不进入冷却：一次偶发抖动不该把健康 provider
    // 踢出候选。达到阈值才开始冷却，之后每次失败仍按指数退避延长。
    if (e.consecutive_failures >= this.failureThreshold && !cooldownDisabled) {
      const base = kind === 'auth_failed' ? this.cooldownAuthMs : this.cooldownErrorMs;
      // 阈值之上的第 1 次失败算 base，之后每次翻倍，上限 10 分钟
      const over = e.consecutive_failures - this.failureThreshold + 1;
      const backoff = Math.min(base * Math.pow(2, Math.min(over - 1, 4)), 600000);
      e.cooldown_until = now + backoff;
    }
    // 鉴权失败额外记到 provider 级：key 作废时同 provider 下所有模型都会
    // 401/403，只在模型级冷却会让每个模型各自重试一轮。cooldownDisabled
    // 是「这条路由先观察不切走」的豁免，鉴权是不可绕过的事实，仍然记账；
    // 但豁免路由不会被 router 排除（见 isAvailable），语义保持不变。
    if (kind === 'auth_failed') this.recordProviderAuthFailure(providerId, kind);
    this.schedulePersist();
  }

  _observeLatency(e, durationMs) {
    if (!Number.isFinite(durationMs) || durationMs < 0) return;
    e.ewma_latency_ms = e.ewma_latency_ms == null
      ? durationMs
      : this.ewmaAlpha * durationMs + (1 - this.ewmaAlpha) * e.ewma_latency_ms;
  }

  _observeCost(e, cost) {
    if (cost == null) return; // 数字形态的 recordSuccess（只传延迟）不应该污染成本统计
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

  recordSelection(providerId, model, at = this.now(), upstream = null) {
    const e = this.entry(providerId, model, upstream);
    e.selections += 1;
    e.last_selected_at = at;
    this.schedulePersist();
  }

  selectionCount(model) {
    let total = 0;
    for (const e of this.map.values()) if (e.model === model) total += Number(e.selections) || 0;
    return total;
  }

  stats(providerId, model, upstream = null) {
    const e = this.map.get(this.key(providerId, model, upstream));
    if (e) return { ...e };
    // 未记录过的组合沿用旧的默认快照形状（不含 last_error / cooldown_disabled）：
    // router 的冷启动打分依赖字段集合稳定，多出来的字段会让调用方误判"有样本"。
    const { last_error, cooldown_disabled, ...blank } = blankEntry(providerId, model, upstream);
    return blank;
  }

  isAvailable(providerId, model, now = this.now(), upstream = null) {
    const e = this.map.get(this.key(providerId, model, upstream));
    // 手动豁免冷却的条目始终算可用：用户明确要它留在候选里
    if (e?.cooldown_disabled === true) return true;
    // provider 级鉴权熔断先于模型级冷却：key 失效时所有模型都过不去，
    // 逐个模型的 cooldown_until 只会让请求多绕几圈才失败。
    if (this.isProviderBlocked(providerId, now)) return false;
    if (!e) return true;
    return e.cooldown_until <= now;
  }

  // 冷却截止时间戳；从未记录过失败的返回 0（等价于"立刻可用"）。
  // router 在全部候选都冷却中时用它挑"最快能恢复"的那一个。
  cooldownUntil(providerId, model, upstream = null) {
    return this.map.get(this.key(providerId, model, upstream))?.cooldown_until ?? 0;
  }

  // 只复位一个条目：同一站点下其它上游模型的健康度不受影响
  reset(providerId, model, upstream = null) {
    if (providerId && model) this.map.delete(this.key(providerId, model, upstream));
    else if (providerId) {
      for (const k of [...this.map.keys()]) if (k.startsWith(providerId + '::')) this.map.delete(k);
    } else this.map.clear();
    // 复位是人工确认「这个渠道现在能用」的动作，provider 级熔断一并解除，
    // 否则面板上复位了单个模型却仍然被整体拦在门外，只能是困惑。
    if (providerId) this.providerMap.delete(providerId);
    else this.providerMap.clear();
    this.schedulePersist();
  }

  // grace 期内（失败未达阈值）仍算可用，但前端要能区分「健康」和「在积累失败」
  state(e, now = this.now()) {
    // provider 级鉴权熔断优先展示：此时模型自己的冷却状态已经不重要了
    if (this.isProviderBlocked(e.provider_id, now)) return 'blocked';
    if (e.cooldown_until > now) return 'cooling';
    if (e.consecutive_failures > 0) return 'degraded';
    return 'ok';
  }

  // 豁免中的条目即使失败累积也不冷却，快照里标出来让前端显示「豁免中」
  markCooldownDisabled(providerId, model, disabled, upstream = null) {
    const e = this.entry(providerId, model, upstream);
    e.cooldown_disabled = !!disabled;
  }

  isCooldownDisabled(providerId, model, upstream = null) {
    return this.map.get(this.key(providerId, model, upstream))?.cooldown_disabled === true;
  }

  snapshot() {
    const now = this.now();
    return [...this.map.values()].map((e) => ({
      ...e,
      available: e.cooldown_until <= now && !this.isProviderBlocked(e.provider_id, now),
      state: this.state(e, now),
      failure_threshold: this.failureThreshold,
      provider_blocked: this.isProviderBlocked(e.provider_id, now),
      // 熔断是 provider 级的，cooldown_until 此刻可能是 0，光看它前端只能说
      // 「鉴权熔断」四个字，说不出还剩多久。补上真实恢复时间。
      provider_blocked_until: this.providerQuarantineUntil(e.provider_id),
    }));
  }

  // 路由条目的豁免开关写入后，相关 health 条目要同步标记，
  // 否则已经累积失败的条目不会立刻反映「现在豁免了」
  applyRouteCooldownFlag(providerId, model, disabled, upstream = null) {
    this.markCooldownDisabled(providerId, model, disabled, upstream);
  }

  // ===== 持久化 =====
  // 目的不是「记住所有细节」，而是让重启后仍能回答：哪个 provider 昨天一直在
  // 挂、冷却到几点。因此只恢复最近 persistMaxAgeMs 内有过活动的条目。
  load() {
    if (!this.persistPath) return 0;
    let raw;
    try {
      raw = JSON.parse(fs.readFileSync(this.persistPath, 'utf8'));
    } catch {
      return 0; // 首次启动、文件损坏都不是错误：从零开始即可
    }
    const entries = Array.isArray(raw?.entries) ? raw.entries : [];
    const now = this.now();
    let restored = 0;
    for (const item of entries) {
      if (!item || typeof item.provider_id !== 'string' || typeof item.model !== 'string') continue;
      const last = Math.max(Number(item.last_success_at) || 0, Number(item.last_failure_at) || 0);
      if (!last || now - last > this.persistMaxAgeMs) continue;
      const e = blankEntry(item.provider_id, item.model,
        typeof item.upstream_model === 'string' ? item.upstream_model : null);
      for (const field of NUMERIC_FIELDS) {
        // null 表示还没有样本，不能让 Number(null) 把它恢复成实测 0。
        if (item[field] == null) continue;
        const n = Number(item[field]);
        if (Number.isFinite(n) && n >= 0) e[field] = n;
      }
      // 归档时还没到期的冷却才有意义；已经过期的归零，快照里不会出现
      // 「available=false 但 cooldown_until 在过去」这种自相矛盾的状态。
      if (e.cooldown_until <= now) e.cooldown_until = 0;
      e.last_error = typeof item.last_error === 'string' ? item.last_error : null;
      e.cooldown_disabled = item.cooldown_disabled === true;
      this.map.set(this.key(e.provider_id, e.model, e.upstream_model), e);
      restored += 1;
    }
    // provider 级熔断同样恢复：重启不该让一个已确认失效的 key 重新开始
    // 「冷却 5 分钟 → 重试 → 再失败」的循环。已过期的不恢复。
    const providers = Array.isArray(raw?.providers) ? raw.providers : [];
    for (const item of providers) {
      if (!item || typeof item.provider_id !== 'string') continue;
      const p = blankProviderEntry(item.provider_id);
      for (const field of PROVIDER_NUMERIC_FIELDS) {
        const n = Number(item[field]);
        if (Number.isFinite(n) && n >= 0) p[field] = n;
      }
      if (p.quarantine_until <= now) p.quarantine_until = 0;
      p.last_auth_error = typeof item.last_auth_error === 'string' ? item.last_auth_error : null;
      this.providerMap.set(item.provider_id, p);
    }
    return restored;
  }

  // 原子写：先写临时文件再 rename。直接覆盖的话，进程在写一半时被杀会留下
  // 半个 JSON，下一次启动 load() 只能当损坏处理，等于丢掉全部历史。
  save() {
    if (!this.persistPath) return false;
    try {
      const payload = {
        format: HEALTH_FILE_FORMAT,
        saved_at: this.now(),
        entries: [...this.map.values()],
        providers: [...this.providerMap.values()],
      };
      fs.mkdirSync(path.dirname(this.persistPath), { recursive: true });
      const tmp = `${this.persistPath}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(payload));
      fs.renameSync(tmp, this.persistPath);
      return true;
    } catch (err) {
      // 磁盘满/只读不该影响推理主链路：健康数据是观测资产，丢了能重新积累。
      if (!this._persistWarned) {
        this._persistWarned = true;
        console.warn(`[health] 健康状态落盘失败（后续静默重试）: ${err.message}`);
      }
      return false;
    }
  }

  // 每个请求都会改计数，逐次写盘会把磁盘打满；这里做去抖，只在安静
  // persistDebounceMs 之后落一次。unref 保证定时器不会拖住进程退出。
  schedulePersist() {
    if (!this.persistPath) return;
    if (this._persistTimer) return;
    this._persistTimer = setTimeout(() => {
      this._persistTimer = null;
      this.save();
    }, this.persistDebounceMs);
    this._persistTimer.unref?.();
  }

  flush() {
    if (this._persistTimer) {
      clearTimeout(this._persistTimer);
      this._persistTimer = null;
    }
    return this.save();
  }
}
