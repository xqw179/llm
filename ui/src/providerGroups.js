// 站点分组与 id 派生的纯逻辑，ProvidersPage / RoutesPage 共用。
// 数据模型仍是「一个 provider 条目 = 一个 type」；「站点」只是前端按
// base_url + 脱敏 api_key 派生出来的分组概念，不落盘、不改配置格式。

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

// 站点分组键：base_url + 脱敏 api_key。列表接口返回的 api_key 已是 maskKey
// 输出，同 key 必同掩码，可安全用作分组键（脱敏值本身不是凭据）。
export function siteKeyOf(p) {
  return `${p.base_url}\n${p.api_key ?? ''}`;
}

// providers → 站点组：{ key, name, baseUrl, members }，成员按 PROVIDER_TYPES 顺序排，
// 组名取组内第一条的 name。入组顺序即返回顺序（Map 保序），调用方需要别的顺序自行排。
export function groupProviders(providers) {
  const byKey = new Map();
  for (const p of providers) {
    const key = siteKeyOf(p);
    if (!byKey.has(key)) byKey.set(key, []);
    byKey.get(key).push(p);
  }
  const order = (t) => PROVIDER_TYPES.indexOf(t);
  return [...byKey.entries()].map(([key, members]) => {
    const sorted = [...members].sort((a, b) => order(a.type) - order(b.type) || a.id.localeCompare(b.id));
    return { key, name: sorted[0]?.name || sorted[0]?.id || '未命名站点', baseUrl: sorted[0]?.base_url || '', members: sorted };
  });
}

// 组内已有 type 的差集 = 该站点还缺哪些协议类型（行内「添加类型」用）。
export function missingTypes(group) {
  const have = new Set(group.members.map((m) => m.type));
  return PROVIDER_TYPES.filter((t) => !have.has(t));
}
