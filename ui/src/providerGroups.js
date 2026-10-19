// 站点分组与 id 派生是前端改造的核心纯逻辑，ProvidersPage / RoutesPage 两页共用。
// 后端模型仍是「一个 provider 条目 = 一个 type」；站点和凭据分组只在前端派生。

export const PROVIDER_TYPES = ['openai-chat', 'openai-responses', 'anthropic-messages'];

// id 派生后缀：openai-chat 用裸 id（多数站的主力协议，保持 merge 这类命名习惯），
// 其余协议各带固定后缀。批量创建（多选类型）与行内「添加类型」共用同一规则。
export const TYPE_SUFFIX = {
  'openai-chat': '',
  'openai-responses': '-responses',
  'anthropic-messages': '-anthropic',
};

export function idForType(baseId, type) {
  return `${baseId}${TYPE_SUFFIX[type] ?? ''}`;
}

// 把条目 id 末尾的已知类型后缀剥掉得到 base id；没后缀可剥就原样返回。
export function stripTypeSuffix(id) {
  for (const s of Object.values(TYPE_SUFFIX)) {
    if (s && id.endsWith(s) && id.length > s.length) return id.slice(0, id.length - s.length);
  }
  return id;
}

// 新增表单的「将创建哪些条目」：勾选集按 PROVIDER_TYPES 顺序排，逐个派生 id。
export function plannedCreates(baseId, selectedTypes) {
  const base = baseId.trim();
  return PROVIDER_TYPES
    .filter((t) => selectedTypes.includes(t))
    .map((type) => ({ type, id: idForType(base, type) }));
}

// 分组按实际请求地址归一化：协议/主机大小写、默认端口和末尾斜杠不影响站点身份；
// 路径和查询参数仍保留，避免把 /v1 与 /v2 或不同租户路径合并。
export function normalizeBaseUrl(baseUrl) {
  const raw = String(baseUrl ?? '').trim();
  if (!raw) return '';
  try {
    const url = new URL(raw);
    const path = url.pathname.replace(/\/+$/, '');
    return `${url.protocol}//${url.host}${path}${url.search}`;
  } catch {
    return raw;
  }
}

// 站点键只看规范化后的 base_url；同站点的不同 API Key 由 credentialKeyOf 再拆成子组。
export function siteKeyOf(p) {
  return normalizeBaseUrl(p.base_url);
}

// 后端列表响应优先提供 HMAC 指纹，旧客户端/测试数据没有该字段时退回脱敏值。
// 这样不会把真实 key 带到浏览器，同时避免短 key 都显示 *** 时被错误合并。
export function credentialKeyOf(p) {
  return p.api_key_fingerprint || (p.api_key ? `masked:${p.api_key}` : 'anonymous');
}

export function credentialLabelOf(p) {
  // 配了 group（站内套餐/专线）就用它——这是用户能记住的名字。
  // 没配时退回脱敏 key + 指纹；指纹每个进程重启都会重新生成，只适合当次
  // 会话里的区分，不适合作为长期标签。
  if (p.group) return p.group;
  if (!p.api_key && (!p.api_key_fingerprint || p.api_key_fingerprint === 'anonymous')) return '匿名 Key';
  const masked = p.api_key || '已配置 Key';
  const fingerprint = p.api_key_fingerprint && p.api_key_fingerprint !== 'anonymous'
    ? ` · #${p.api_key_fingerprint}`
    : '';
  return `${masked}${fingerprint}`;
}

function sortMembers(members) {
  const order = (t) => {
    const index = PROVIDER_TYPES.indexOf(t);
    return index === -1 ? PROVIDER_TYPES.length : index;
  };
  return [...members].sort((a, b) => order(a.type) - order(b.type) || a.id.localeCompare(b.id));
}

function groupCredentials(members) {
  const byKey = new Map();
  for (const p of members) {
    const key = credentialKeyOf(p);
    if (!byKey.has(key)) byKey.set(key, []);
    byKey.get(key).push(p);
  }
  return [...byKey.entries()].map(([key, groupMembers]) => {
    const sorted = sortMembers(groupMembers);
    const first = sorted[0];
    return {
      key,
      label: credentialLabelOf(first || {}),
      group: first?.group || '',
      name: first?.name || first?.id || '未命名站点',
      fingerprint: first?.api_key_fingerprint || '',
      members: sorted,
    };
  });
}

// providers -> 站点组 -> 凭据子组。members 保留站点内的扁平成员，供 RoutesPage
// 继续按站点选择；ProvidersPage 使用 credentials 做第二层展示和缺失类型计算。
export function groupProviders(providers) {
  const byKey = new Map();
  for (const p of providers) {
    const key = siteKeyOf(p);
    if (!byKey.has(key)) byKey.set(key, []);
    byKey.get(key).push(p);
  }
  return [...byKey.entries()].map(([key, members]) => {
    const sorted = sortMembers(members);
    // 同一站点（同 base_url）可能挂了多组凭据，各组 name 常不同；单组凭据
    // 里也可能有多个 name 不同的入口（同账号的低价/主入口）。只有组内
    // name 完全一致时才用 name，否则退回 base_url 的 host，避免分组名
    // 和成员对不上号。凭据层各自显示自己的 name 和 key 标签。
    const creds = groupCredentials(sorted);
    // 标题用「去掉协议/副本后缀后的站点名」：小水管 / 小水管 (副本) /
    // 小水管 (anthropic) 是同一个站，标题不该退化成 host。
    const cleanSiteName = (n) => String(n || '')
      .replace(/\s*[（(](副本|copy|anthropic|responses|claude)[）)]\s*$/i, '')
      .trim();
    const names = new Set(sorted.map((m) => cleanSiteName(m.name)).filter(Boolean));
    const uniformName = names.size === 1 ? [...names][0] : null;
    const hostName = (() => { try { return new URL(key).host || key; } catch { return key; } })();
    return {
      key,
      name: uniformName || hostName,
      baseUrl: key,
      members: sorted,
      credentials: creds,
    };
  });
}

// 组内已有 type 的差集 = 该凭据还缺哪些协议类型（行内「添加类型」用）。
export function missingTypes(group) {
  const have = new Set(group.members.map((m) => m.type));
  return PROVIDER_TYPES.filter((t) => !have.has(t));
}
