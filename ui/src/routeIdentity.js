// 路由条目的身份 = provider + 实际发往上游的模型名。
//
// 同一站点在同一个网关模型下可以挂多个上游模型（agent2api→hy4flash 与
// agent2api→deepseek…），只按 provider_id 做 key / 去重 / 批量改会把它们
// 当成同一条，点一行改多行。这里集中放身份与健康 key 的纯函数，路由页、
// 新增弹窗、测试控制台、观测页共用同一套口径，避免各写一份不一致。
//
// 与后端保持一致（server/src/core/health.js 的 key）：
//   upstream_model 为空、或与网关模型 ID 相同时，身份/健康 key 保持
//   provider::model，只有真的换了上游模型才多一段 ::upstream。

export function trimUpstream(value) {
  return typeof value === 'string' ? value.trim() : '';
}

// 归一化后的上游模型名：空串表示「与网关模型 ID 相同」，不写入配置。
export function normalizeUpstreamModel(model, value) {
  const upstream = trimUpstream(value);
  return upstream && upstream !== model ? upstream : '';
}

// 条目实际发往上游的模型名（没配 upstream_model 时就是网关模型 ID）。
export function routeUpstreamOf(model, entry) {
  return normalizeUpstreamModel(model, entry?.upstream_model) || model;
}

// React key、按行定位都走这个身份：同 provider 不同上游不冲突。
export function routeEntryKey(model, entry) {
  return `${entry?.provider_id || ''}::${normalizeUpstreamModel(model, entry?.upstream_model)}`;
}

// 跨模型共用的 UI 状态（行内编辑草稿）要带模型前缀：两个模型里同站点同上游
// 的行不应共享一份输入框内容。
export function routeRowKey(model, entry) {
  return `${model}::${routeEntryKey(model, entry)}`;
}

export function sameRouteEntry(model, a, b) {
  return routeEntryKey(model, a) === routeEntryKey(model, b);
}

// 健康快照的 key：与后端 HealthStore.key 同构。
export function healthKeyOf(providerId, model, upstream = '') {
  const up = normalizeUpstreamModel(model, upstream);
  return up ? `${providerId}::${model}::${up}` : `${providerId}::${model}`;
}

// 健康快照条目反查用的 key（快照里只有真换了上游才有 upstream_model 字段）。
export function entryHealthKey(model, entry) {
  return healthKeyOf(entry?.provider_id, model, entry?.upstream_model);
}

// 行内文案：把「同站点多个上游模型」一眼区分开。
export function describeRouteEntry(model, entry) {
  const upstream = normalizeUpstreamModel(model, entry?.upstream_model);
  return upstream ? `${entry?.provider_id || '?'} → ${upstream}` : String(entry?.provider_id || '?');
}

// 去掉完全相同的条目（同站点 + 同上游），保留先出现的那条。
// 后端 router 本来也会跳过重复身份，但配置里留两份会让人以为真的挂了两条。
export function dedupeRouteEntries(model, list) {
  const seen = new Set();
  const out = [];
  for (const entry of Array.isArray(list) ? list : []) {
    const key = routeEntryKey(model, entry);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(entry);
  }
  return out;
}

// 按优先级列出一个模型下所有「可测试的路由条目」：同站点多个上游模型各自一条。
// 测试控制台的定点/批量测试都用它，避免只按 provider_id 去重。
export function uniqueRouteEntries(model, list) {
  const sorted = [...(Array.isArray(list) ? list : [])].sort((a, b) =>
    (a?.priority ?? 999) - (b?.priority ?? 999)
    || String(a?.provider_id ?? '').localeCompare(String(b?.provider_id ?? ''))
    || String(a?.upstream_model ?? '').localeCompare(String(b?.upstream_model ?? '')));
  return dedupeRouteEntries(model, sorted.filter((entry) => entry?.provider_id));
}

// 构造一条路由条目：上游模型与网关 ID 相同时不写字段（旧配置零迁移）。
export function buildRouteEntry(model, providerId, upstreamModel, extra = {}) {
  const upstream = normalizeUpstreamModel(model, upstreamModel);
  return {
    provider_id: providerId,
    ...extra,
    ...(upstream ? { upstream_model: upstream } : {}),
  };
}

// 新增弹窗的勾选集 -> PUT /api/routes/:model 的 body。
// 同一 provider 的不同上游模型各占一条，按勾选顺序编号；完全重复的身份只留一条。
export function buildRouteList(model, picks) {
  const entries = dedupeRouteEntries(model, (Array.isArray(picks) ? picks : [])
    .map((p) => buildRouteEntry(model, p?.provider_id, p?.upstream_model)));
  return entries.map((entry, index) => ({ ...entry, priority: index + 1, enabled: true }));
}
