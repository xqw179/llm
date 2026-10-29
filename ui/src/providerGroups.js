// 站点分组与 id 派生是前端改造的核心纯逻辑，ProvidersPage / RoutesPage 两页共用。
// 后端模型仍是「一个 provider 条目 = 一个 type」；站点和凭据分组只在前端派生。

// 排序显式指定中文（含数字感知）：`localeCompare` 不传参数时用运行环境的默认
// 语言，在 en-US 的机器/CI 上中文会退化成按码位排（乙 在 甲 前面），同一个
// 页面换个环境顺序就变。网关的用户命名基本都是中文，固定中文排序才可预期。
const NAME_COLLATOR = new Intl.Collator('zh-Hans-CN', { numeric: true, sensitivity: 'variant' });
const compareNames = (a, b) => NAME_COLLATOR.compare(String(a ?? ''), String(b ?? ''));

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
  // id 用同一套比较器：数字感知让 p2 排在 p10 前面，而不是按码位 p10 < p2。
  return [...members].sort((a, b) => order(a.type) - order(b.type) || compareNames(a.id, b.id));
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

// 站点摘要里的健康度合成：多协议共用一把 key，健康本就是一体的，按协议分开
// 显示会让人误判「anthropic 挂了、chat 还行」。
// tone 只表达「现在能不能用」（熔断 / 冷却），成功率放进 text 当质量参考——
// 健康样本是累计值，一次历史失败会永久留在分母里，拿它变红会让所有跑过一阵的
// 渠道都标红，警示就失效了。
export function summarizeHealth(members, healthById) {
  let successes = 0;
  let failures = 0;
  let latencySum = 0;
  let latencyN = 0;
  let cooling = false;
  let blocked = false;
  for (const p of members) {
    if (p.auth_blocked) blocked = true;
    const h = healthById?.[p.id];
    if (!h) continue;
    successes += h.successes || 0;
    failures += h.failures || 0;
    if (h.latencySum > 0) {
      latencySum += h.latencySum;
      latencyN += h.latencyN;
    }
    if (h.cooling) cooling = true;
  }
  const total = successes + failures;
  const rate = total > 0 ? (successes / total) * 100 : null;
  const latency = latencyN > 0 ? latencySum / latencyN : null;

  let tone = 'idle';
  let title = '暂无调用记录';
  if (blocked) {
    tone = 'err';
    // 指路要指到真存在的控件：解除入口在站点卡片 / 表格行的 ⋯ 菜单里。
    title = '鉴权失效已熔断：换 key，或在 ⋯ 菜单里解除鉴权熔断';
  } else if (cooling) {
    tone = 'warn';
    title = '正在冷却：连续失败达到阈值';
  } else if (total === 0) {
    tone = 'idle';
  } else if (failures > successes) {
    tone = 'err';
    title = `成功率 ${rate.toFixed(1)}%：失败多于成功`;
  } else if (failures > 0) {
    tone = 'warn';
    title = `成功率 ${rate.toFixed(1)}%：有过失败，当前可用`;
  } else {
    tone = 'ok';
    title = `成功率 ${rate.toFixed(1)}%`;
  }

  const parts = [];
  if (total > 0) {
    parts.push(`成功 ${successes}`);
    if (failures > 0) parts.push(`失败 ${failures}`);
  }
  if (latency != null) parts.push(latency >= 1000 ? `${(latency / 1000).toFixed(1)}s` : `${Math.round(latency)}ms`);
  return { tone, title, text: parts.length > 0 ? parts.join(' · ') : '无样本', rate };
}

// 站点视图分节：配了 group 就按分组分节（用户自己定义的站内分组语义），一个
// 都没配时退化成「启用中 / 已停用」，停用区默认收起——否则停用渠道散在启用
// 渠道中间，灰卡反复打断扫视还占掉半个首屏。
// 节内一律「启用优先 + 站名」，折叠态下这决定了先看到哪些站。
export function buildSiteSections(groups) {
  const grouped = groups.some((g) => g.members.some((m) => m.group));
  let sections;
  if (grouped) {
    const byName = new Map();
    for (const g of groups) {
      const name = g.members.map((m) => m.group).find(Boolean) || '未分组';
      if (!byName.has(name)) byName.set(name, []);
      byName.get(name).push(g);
    }
    sections = [...byName.entries()]
      .sort((a, b) => (a[0] === '未分组' ? 1 : 0) - (b[0] === '未分组' ? 1 : 0) || compareNames(a[0], b[0]))
      .map(([name, list]) => ({
        key: `group:${name}`, label: name, note: `${list.length} 个站点`, groups: list, defaultOpen: true,
      }));
  } else {
    const enabled = groups.filter((g) => g.members.some((m) => m.enabled));
    const disabled = groups.filter((g) => !g.members.some((m) => m.enabled));
    sections = [
      { key: 'enabled', label: '启用中', note: `${enabled.length} 个站点`, groups: enabled, defaultOpen: true },
      { key: 'disabled', label: '已停用', note: `${disabled.length} 个站点`, groups: disabled, defaultOpen: false },
    ].filter((s) => s.groups.length > 0);
  }
  return sections.map((s) => ({
    ...s,
    groups: [...s.groups].sort((a, b) => {
      const ea = a.members.some((m) => m.enabled) ? 0 : 1;
      const eb = b.members.some((m) => m.enabled) ? 0 : 1;
      return ea - eb || compareNames(a.name, b.name);
    }),
  }));
}
