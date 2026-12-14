// provider 编辑表单的脏检查。抽成独立模块是因为它决定「关弹窗要不要二次确认」：
// 判错的代价是用户粘贴的一整条 key 被静默丢弃，或者每点一次取消都弹一次确认。

export const EMPTY_FORM = {
  id: '', name: '', base_url: '', api_key: '', enabled: true,
  max_concurrency: '', cost_usd: '', network: 'inherit', egress: 'node', group: '',
  redact_secrets: 'inherit',
};

// 字段顺序固定、空值统一成 ''：`0` 与 ''、`undefined` 与 '' 在表单里等价，
// 不该被算成「改过」。只用于比较，不参与提交。
export function formSnapshot(f) {
  if (!f) return '';
  return JSON.stringify([
    f.id ?? '', f.name ?? '', f.base_url ?? '', f.api_key ?? '', f.enabled !== false,
    String(f.max_concurrency ?? ''), String(f.cost_usd ?? ''),
    f.network || 'inherit', f.egress || 'node', f.group || '',
    f.redact_secrets || 'inherit',
    Array.isArray(f.types) ? f.types.join(',') : '',
  ]);
}

// 列表响应里混着 auth_blocked / remaining_ms / __missing 这类运行时派生值和
// 视图标记，它们不属于表单。整份展开进 form 就会随 PUT 回传、甚至落盘。
export function formFromProvider(p) {
  return {
    id: p.id,
    name: p.name || '',
    base_url: p.base_url || '',
    api_key: '', // 留空表示不修改
    enabled: p.enabled !== false,
    max_concurrency: p.max_concurrency ?? '',
    cost_usd: p.cost_usd ?? '',
    network: p.network || 'inherit',
    egress: p.egress || 'node',
    group: p.group || '',
    // 三态统一成字符串：'inherit' 表示「跟随网关默认」，提交时对应 null。
    // 若把 null 直接当『关』，面板会把没表态的 provider 显示成关闭，改一下
    // 其它字段就会顺手把 false 写进磁盘。
    redact_secrets: p.redact_secrets === true ? 'on' : p.redact_secrets === false ? 'off' : 'inherit',
    type: p.type,
  };
}
