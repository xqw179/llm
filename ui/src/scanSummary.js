// 扫描结果的派生视图：把「一堆 provider 状态 + 一堆上游模型」压成弹窗真正
// 需要回答的三个问题——哪些站挂了、哪些模型值得加、剩下的长尾是什么。
// 全是纯函数，便于单测（界面只负责摆位置）。

// 上游错误串是「类型 (HTTP 状态)」，直接铺进表里读不动，换中文短语。
// 未收录的类型原样返回，宁可露出原始值也不要吞掉信息。
const ERROR_LABELS = {
  auth_failed: '鉴权失败',
  cloudflare_block: '被 Cloudflare 挡',
  network: '网络不可达',
  timeout: '超时',
  rate_limited: '被限流',
  not_found: '模型列表路径不对',
  bad_response: '返回格式异常',
  http_error: 'HTTP 错误',
};

export function humanizeScanError(raw) {
  if (!raw) return '获取不到';
  const text = String(raw).trim();
  const m = /^([a-z_]+)\s*(?:\(HTTP\s*(\d+)\))?/i.exec(text);
  if (!m) return text;
  const label = ERROR_LABELS[m[1]] || m[1];
  return m[2] ? `${label} ${m[2]}` : label;
}

// 协议类型在窄列里太长（openai-chat / anthropic-messages），缩写后仍能区分
const TYPE_LABELS = {
  'openai-chat': 'chat',
  'openai-responses': 'responses',
  'openai-completions': 'completions',
  'anthropic-messages': 'anthropic',
};

export function shortProviderType(type) {
  return TYPE_LABELS[type] || type;
}

// 站点健康。失败置顶（那是要动手的），可用按模型数降序（最全的排前面），
// 未启用只留计数——7 行「未启用」在表里是纯噪音。
export function summarizeSites(providers, scanById) {
  const failed = [];
  const ok = [];
  const pending = [];
  const off = [];
  for (const provider of providers) {
    if (!provider.enabled) { off.push(provider); continue; }
    const state = scanById[provider.id];
    if (!state || state.status === 'loading') { pending.push(provider); continue; }
    if (state.status === 'ok') {
      ok.push({ provider, models: state.models || [] });
    } else {
      failed.push({
        provider,
        error: state.error || '',
        label: humanizeScanError(state.error),
      });
    }
  }
  failed.sort((a, b) => a.label.localeCompare(b.label) || a.provider.id.localeCompare(b.provider.id));
  ok.sort((a, b) => b.models.length - a.models.length || a.provider.id.localeCompare(b.provider.id));
  const allModels = new Set();
  for (const entry of ok) for (const m of entry.models) allModels.add(m);
  return {
    total: providers.length,
    enabled: providers.length - off.length,
    failed,
    ok,
    pending,
    off,
    okCount: ok.length,
    failCount: failed.length,
    pendingCount: pending.length,
    offCount: off.length,
    modelCount: allModels.size,
  };
}

// 同一把 key 常被挂成多个协议端点（openai-chat / anthropic / responses）。
// 这时一起 401 说明 key 本身过期，逐个点开猜是白费功夫；反过来「同 key 只有
// 一个端点挂」才是该端点自己的配置问题。这两种结论现在界面完全不提。
export function keyShareGroups(providers, scanById) {
  const groups = new Map();
  for (const provider of providers) {
    if (!provider.enabled || !provider.api_key_fingerprint) continue;
    const state = scanById[provider.id];
    if (!state || state.status === 'loading') continue;
    if (!groups.has(provider.api_key_fingerprint)) groups.set(provider.api_key_fingerprint, { failed: [], ok: [] });
    groups.get(provider.api_key_fingerprint)[state.status === 'ok' ? 'ok' : 'failed'].push(provider.id);
  }
  const out = new Map();
  for (const [fingerprint, { failed, ok }] of groups) {
    // 一把 key 只挂一个端点时没有对照，不构成证据，别硬套结论
    if (failed.length === 0 || failed.length + ok.length < 2) continue;
    for (const id of failed) {
      // 全失败 -> key 本身有问题；有成功的兄弟端点 -> 是这个端点的配置问题
      out.set(id, {
        key: fingerprint,
        hint: ok.length === 0
          ? `同 key 的 ${failed.length} 个端点全失败，多半是 key 失效`
          : `同 key 有 ${ok.length} 个端点正常，问题在本端点`,
      });
    }
  }
  return out;
}

export function keyShareHints(providers, scanById) {
  const hints = new Map();
  for (const [id, info] of keyShareGroups(providers, scanById)) hints.set(id, info.hint);
  return hints;
}

// 「N 站扫不通」这个数字没有行动价值：没挂任何路由的站点失败，不影响一条请求。
// 拆成「影响请求」和「仅目录」两档，前者才是要动手的。
// routeCountByProvider: { [providerId]: 被多少条路由引用 }
export function splitFailedByImpact(failed, routeCountByProvider = {}) {
  const impacting = [];
  const catalogOnly = [];
  for (const item of failed) {
    const routeCount = routeCountByProvider[item.provider.id] || 0;
    (routeCount > 0 ? impacting : catalogOnly).push({ ...item, routeCount });
  }
  return {
    impacting,
    catalogOnly,
    // 失败站点背后一共挂着多少条路由——比「几个站」更接近用户的实际损失
    impactedRoutes: impacting.reduce((sum, item) => sum + item.routeCount, 0),
  };
}

// 同一把 key 下的多个失败端点合成一行：3 行重复同一句「key 失效」既占高度，
// 也让人误以为是 3 个独立问题。没有同组证据的站点各自成行。
export function groupFailedSites(failed, shareInfo) {
  const groups = [];
  const byKey = new Map();
  for (const item of failed) {
    const info = shareInfo.get(item.provider.id);
    if (!info) {
      groups.push({
        key: item.provider.id,
        ids: [item.provider.id],
        types: [item.provider.type],
        label: item.label,
        hint: null,
      });
      continue;
    }
    const existing = byKey.get(info.key);
    if (existing) {
      existing.ids.push(item.provider.id);
      existing.types.push(item.provider.type);
      continue;
    }
    const group = {
      key: info.key,
      ids: [item.provider.id],
      types: [item.provider.type],
      label: item.label,
      hint: info.hint,
    };
    byKey.set(info.key, group);
    groups.push(group);
  }
  return groups;
}

// 「可添加」里绝大多数只有单站支持。单站挂上去没有任何 fallback 可言，多半是
// 聚合站的公开目录（nvidia 一家就列了 83 个），不该和多站模型同等视觉权重。
export function splitAddable(addable, supportMap) {
  const multi = [];
  const single = [];
  for (const model of addable) {
    const sites = supportMap[model] || [];
    (sites.length >= 2 ? multi : single).push({ model, sites });
  }
  return { multi, single };
}

// 单站目录按来源站点分组，让「112 个里 83 个来自 nvidia」一眼可见。
export function groupBySource(single) {
  const map = new Map();
  for (const { model, sites } of single) {
    const site = sites[0] || '(未知站点)';
    if (!map.has(site)) map.set(site, []);
    map.get(site).push(model);
  }
  return [...map.entries()]
    .map(([site, models]) => ({ site, models }))
    .sort((a, b) => b.models.length - a.models.length || a.site.localeCompare(b.site));
}

// 搜索框同时作用于多站与单站两块：输入关键词时不该只筛一半结果。
export function filterByKeyword(list, keyword) {
  const kw = keyword.trim().toLowerCase();
  if (!kw) return list;
  return list.filter((item) => item.model.toLowerCase().includes(kw));
}
