// 批量导出 / 导入：把 provider 与路由配置整体搬到另一个实例。
//
// 安全约束：
// - 导出文件**可以**包含明文密钥（用户主动导出迁移），接口必须显式带
//   include_secrets=true 才写明文，默认脱敏
// - 导入是「按 id 合并」而非整体覆盖：已存在的 provider 默认跳过，
//   避免导入旧快照悄悄覆盖新 key；显式 overwrite=true 才覆盖
// - 导入的 provider 必须通过完整校验，和新建走同一套规则

import { validateProviderConfig, normalizeModelDefaults } from '../config/loader.js';

const EXPORT_FORMAT = 'llm-local-transfer-v1';

// 按条件导出。include_secrets=false 时密钥位置写 null + 变量名提示，
// 文件可安全分享给别人看结构；true 时明文写出，用于自用迁移。
export function buildTransferExport(cfg, { providerIds = null, includeSecrets = false } = {}) {
  const want = providerIds && providerIds.length > 0 ? new Set(providerIds) : null;
  const providers = cfg.providers
    .filter((p) => !want || want.has(p.id))
    .map((p) => exportProvider(p, includeSecrets));

  // 路由只导出「涉及的 provider 全都在本次导出范围内」的模型，否则导出
  // 出来的路由会引用不存在的站点，导入时全部白挂
  const exportedIds = new Set(providers.map((p) => p.id));
  const routes = {};
  for (const [model, entries] of Object.entries(cfg.routes || {})) {
    if (!Array.isArray(entries)) continue;
    const kept = entries.filter((r) => exportedIds.has(r.provider_id));
    if (kept.length > 0) routes[model] = kept;
  }

  const modelDefaults = {};
  for (const [model, defaults] of Object.entries(cfg.model_defaults || {})) {
    if (Object.hasOwn(routes, model)) {
      Object.defineProperty(modelDefaults, model, {
        value: { ...defaults }, configurable: true, enumerable: true, writable: true,
      });
    }
  }

  return {
    format: EXPORT_FORMAT,
    exported_at: new Date().toISOString(),
    include_secrets: includeSecrets,
    providers,
    routes,
    model_defaults: modelDefaults,
  };
}

function exportProvider(p, includeSecrets) {
  // 只写出有值的字段：undefined 也写进去会让导入校验把「未配置」当成非法值
  const out = {
    id: p.id,
    name: p.name || p.id,
    type: p.type,
    base_url: p.base_url,
    enabled: p.enabled !== false,
    headers: { ...(p.headers || {}) },
    paths: { ...(p.paths || {}) },
  };
  for (const [field, value] of [
    ['timeout_ms', p.timeout_ms],
    ['max_concurrency', p.max_concurrency],
    ['cost_usd', p.cost_usd],
    // 三态：只有显式 true/false 才写；没表态的 provider 导出后再导入时
    // 仍然继承目标网关的 gateway.redact_secrets。
    ['redact_secrets', p.redact_secrets],
  ]) {
    if (value !== undefined && value !== null && value !== '') out[field] = value;
  }
  if (includeSecrets) {
    out.api_key = p.api_key || '';
  } else {
    // 不带密钥时给出变量名提示（若是 ${ENV} 引用），方便在新机器上配环境变量
    out.api_key = null;
    const m = /^\$\{([A-Za-z_][A-Za-z0-9_]*)\}$/.exec(p.api_key || '');
    out.api_key_variable = m ? m[1] : null;
  }
  return out;
}

// 导入校验：返回 { ok, providers, routes, errors[] }，不抛异常，
// 让调用方决定哪些错误可容忍（部分导入）哪些必须整体拒绝。
export function validateTransferImport(payload, { existingIds = [], knownTypes = [] } = {}) {
  const errors = [];
  if (!payload || typeof payload !== 'object') return { ok: false, providers: [], routes: [], errors: ['导入内容必须是 JSON 对象'] };
  if (payload.format !== EXPORT_FORMAT) {
    errors.push(`导入文件格式标识不符（期望 ${EXPORT_FORMAT}，实际 ${payload.format || '缺失'}）`);
    return { ok: false, providers: [], routes: [], errors };
  }
  if (!Array.isArray(payload.providers)) {
    errors.push('providers 必须是数组');
    return { ok: false, providers: [], routes: [], errors };
  }
  const existing = new Set(existingIds);
  const incoming = new Map();
  const skipped = [];
  let index = 0;
  for (const raw of payload.providers) {
    index += 1;
    const invalid = validateProviderConfig(raw);
    if (invalid) { errors.push(`第 ${index} 个 provider 校验失败：${invalid}`); continue; }
    if (incoming.has(raw.id)) { errors.push(`导入文件内 provider id 重复：${raw.id}`); continue; }
    if (existing.has(raw.id)) { skipped.push(raw.id); continue; }
    incoming.set(raw.id, raw);
  }
  // 路由只保留「provider 在本次导入集合或已存在集合里」的条目
  const allowed = new Set([...existing, ...incoming.keys()]);
  const routes = {};
  if (payload.routes && typeof payload.routes === 'object') {
    for (const [model, entries] of Object.entries(payload.routes)) {
      if (!Array.isArray(entries)) { errors.push(`模型 ${model} 的路由必须是数组`); continue; }
      const seen = new Set();
      const kept = entries.filter((r) => {
        if (!r || typeof r !== 'object' || !allowed.has(r.provider_id)) return false;
        const upstream = typeof r.upstream_model === 'string' && r.upstream_model.trim()
          ? r.upstream_model.trim() : model;
        const key = JSON.stringify([r.provider_id, upstream]);
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      });
      if (kept.length > 0) routes[model] = kept;
      else if (entries.length > 0) errors.push(`模型 ${model} 的路由全部引用了未知 provider，已跳过`);
    }
  }
  let modelDefaults = {};
  try {
    modelDefaults = normalizeModelDefaults(payload.model_defaults);
  } catch (err) {
    errors.push(`model_defaults 校验失败：${err.message}`);
    modelDefaults = {};
  }
  for (const model of Object.keys(modelDefaults)) {
    if (!Object.hasOwn(routes, model)) delete modelDefaults[model];
  }
  return { ok: errors.length === 0, providers: [...incoming.values()], routes, model_defaults: modelDefaults, errors, skipped };
}
