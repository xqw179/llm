// provider 的「协议类型 × 站点」这两个维度在多个页面都要用：Providers 页按站点
// 分组展示，Models 页要算「这个模型所在站点还缺哪些类型」。放在这里共享，避免
// 类型清单和 id 命名规则在两个页面各写一份后慢慢漂移。
export const PROVIDER_TYPES = ['openai-chat', 'openai-responses', 'anthropic-messages'];

// suffix 是新建 provider 时的 id 后缀。openai-chat 不加后缀：它是最常见的类型，
// 站点的主 provider 就用站点前缀本身（和现有配置里 pie / pie-anthropic 的习惯一致）。
export const TYPE_META = {
  'openai-chat': { short: 'chat', suffix: '' },
  'openai-responses': { short: 'responses', suffix: '-responses' },
  'anthropic-messages': { short: 'anthropic', suffix: '-anthropic' },
};

export function typeShort(type) {
  return TYPE_META[type]?.short || type;
}

export function derivedId(prefix, type) {
  const suffix = TYPE_META[type]?.suffix ?? `-${type}`;
  return `${prefix}${suffix}`;
}

// 站点身份用 origin，不用完整 base_url：同一个中转站的 anthropic 版 base_url 经常
// 和 chat 版不一样（少一个 /v1 后缀，见 router.js 的 upstreamRequestPath），
// 按完整 base_url 分组会把同一个站拆成两张卡片。
export function siteKeyOf(baseUrl) {
  try {
    return new URL(baseUrl).origin;
  } catch {
    return String(baseUrl || '').trim() || '(未填 base_url)';
  }
}

export function siteHostOf(baseUrl) {
  try {
    return new URL(baseUrl).host;
  } catch {
    return siteKeyOf(baseUrl);
  }
}

// provider name 上常带协议/副本后缀（"小水管 (副本)"、"皓月 · responses"），
// 站点名要把这些去掉，取组内最常见的基名。
function baseName(name) {
  return String(name || '').replace(/\s*[·(（].*$/, '').trim();
}

export function siteNameOf(providers) {
  const counts = new Map();
  for (const p of providers) {
    const n = baseName(p.name) || p.id;
    counts.set(n, (counts.get(n) || 0) + 1);
  }
  const ranked = [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].length - b[0].length);
  return ranked[0]?.[0] || '';
}

// 站点的 id 前缀：组内最短的 id。pie / pie-copy / pie-anthropic -> pie。
export function sitePrefixOf(providers) {
  return providers.map((p) => p.id).sort((a, b) => a.length - b.length || a.localeCompare(b))[0] || '';
}

// 在已有 id 集合里找一个不冲突的 id：优先用 wanted，冲突则加 -2 / -3 …
export function freeId(wanted, takenIds) {
  const taken = new Set(takenIds);
  if (!taken.has(wanted)) return wanted;
  for (let i = 2; i < 100; i += 1) {
    const candidate = `${wanted}-${i}`;
    if (!taken.has(candidate)) return candidate;
  }
  return `${wanted}-${Date.now()}`;
}

// 跨页意图：Models 页点「补协议类型」后要跳到 Providers 页并带上下文。
// hash 路由是白名单精确匹配（见 App.jsx 的 pageFromHash），往 hash 里塞 query
// 会让匹配失败，所以上下文走 sessionStorage 传递，读完即清。
const INTENT_KEY = 'llgw_provider_intent';

export function setProviderIntent(intent) {
  try {
    sessionStorage.setItem(INTENT_KEY, JSON.stringify(intent));
  } catch { /* 隐私模式下 sessionStorage 不可用：退化成没有预填，不影响手动操作 */ }
}

export function takeProviderIntent() {
  try {
    const raw = sessionStorage.getItem(INTENT_KEY);
    sessionStorage.removeItem(INTENT_KEY);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}
