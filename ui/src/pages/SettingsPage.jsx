import { useCallback, useEffect, useState } from 'react';
import { api } from '../api.js';
import { toast } from '../toast.jsx';

// 字段元数据：label / 单位 / 校验。与后端 GATEWAY_EDITABLE 白名单一一对应，
// 后端拒掉的字段前端先挡一层，避免保存按钮点了才报错。
// scale：界面单位 → 配置单位的倍数。配置里存毫秒/字节，界面按分钟/秒/MB 展示，
// 让人填「5 分钟」而不是「300000」；min/max/step 一律按界面单位写。
const FIELDS = [
  { section: '健康与容错', items: [
    { key: 'failure_threshold', label: '连续失败阈值', unit: '次', min: 1, max: 100, int: true,
      hint: '连续失败多少次才进入冷却。单次抖动只计数不冷却' },
    { key: 'cooldown_error_ms', label: '普通错误冷却', unit: '分钟', scale: 60000, min: 0.5, step: 0.5,
      hint: '5xx/超时/网络错误的基准冷却时长，达阈值后按指数退避' },
    { key: 'cooldown_auth_ms', label: '鉴权失败冷却', unit: '分钟', scale: 60000, min: 0.5, step: 0.5,
      hint: '第 2 次 401/403 的冷却；只计数不熔断的那次也用它' },
    { key: 'provider_auth_cooldown_ms', label: '熔断起始时长', unit: '分钟', scale: 60000, min: 1, step: 1,
      hint: '确认 key 失效（连续第 3 次）后整条渠道停摆的起始时长，之后逐次翻倍' },
    { key: 'provider_auth_max_ms', label: '熔断封顶', unit: '分钟', scale: 60000, min: 1, step: 1,
      hint: '指数退避的上限，超过就按这个值循环等待' },
    { key: 'health_ewma_alpha', label: '延迟平滑系数', unit: '', min: 0.01, max: 1, step: 0.05,
      hint: 'EWMA 越大新样本权重越高，0.2 偏稳定、0.5 偏灵敏' },
  ] },
  { section: '请求超时', items: [
    { key: 'request_timeout_ms', label: '请求总超时', unit: '秒', scale: 1000, min: 1, step: 1,
      hint: '到响应头到达为止的上限' },
    { key: 'body_idle_ms', label: '响应体空闲超时', unit: '秒', scale: 1000, min: 1, step: 1,
      hint: '相邻两块数据之间的最大间隔，防止上游发一帧后装死' },
  ] },
  { section: '日志', items: [
    { key: 'max_log_entries', label: '内存日志上限', unit: '条', min: 10, int: true,
      hint: '环状缓冲区大小，超出最旧的被淘汰' },
    { key: 'log_retention', label: '日志文件保留', unit: '份', min: 1, int: true,
      hint: '滚动归档的文件份数' },
    { key: 'max_log_file_bytes', label: '日志文件大小上限', unit: 'MB', scale: 1048576, min: 0.5, step: 0.5,
      hint: '超过后滚动到下一份' },
    { key: 'persistent_logs', label: '持久化日志', unit: '', bool: true,
      hint: '关闭后日志只存内存，重启即丢' },
  ] },
  { section: '目录扫描', items: [
    { key: 'catalog_auto_scan_enabled', label: '自动扫描', unit: '', bool: true,
      hint: '定期向上游拉模型清单' },
    { key: 'catalog_scan_interval_minutes', label: '扫描间隔', unit: '分钟', min: 5, int: true,
      hint: '自动扫描的触发间隔' },
  ] },
  // 嵌套在 gateway.budget 下，key 用点号表示路径，读写时按路径拆开。
  { section: '成本护栏', items: [
    { key: 'budget.daily_usd', label: '每日预算', unit: 'USD', min: 0, step: 1,
      hint: '按 UTC 日桶累计；0 表示不限。到顶即算超限，不是超过才超' },
    { key: 'budget.monthly_usd', label: '每月预算', unit: 'USD', min: 0, step: 1,
      hint: '自然月（UTC）累计；0 表示不限。月底不清零，按日期自动滚动' },
    { key: 'budget.enforce', label: '超限拦截', unit: '', bool: true,
      hint: '关闭时只告警不拦截（默认）。成本是估算值——没配 cost_usd 的通道记 0，所以默认不硬拦' },
  ] },
  { section: '出站秘钥脱敏', items: [
    { key: 'redact_secrets', label: '默认开启脱敏', unit: '', bool: true,
      hint: '发往上游前把 API key / 私钥块 / 连接串密码替换成 [REDACTED:类型]，命中的类型与次数记进请求日志（不记原文）。这里是总闸，单个 provider 可在编辑弹窗里显式开启或关闭；默认关闭，不改变既有行为' },
  ] },
  { section: '网关助手', items: [
    { key: 'assistant_enabled', label: '启用网关助手', unit: '', bool: true,
      hint: '开启后可让外部 CLI agent 只读分析脱敏后的网关状态（看日志、查配置问题）。任务跑在临时工作区，不开放写入与命令执行；需要 npm i -g command-code' },
  ] },
  { section: '模型指纹检测', items: [
    { key: 'fingerprint_enabled', label: '启用指纹检测', unit: '', bool: true,
      hint: '开启后可在「指纹检测」页核对接口背后真正的模型。检测会让模型现写几百个整数，按次计费的上游照常扣费；需要 npm 可选依赖 lmfpd（缺失时该页会提示）' },
  ] },
];

const ALL_KEYS = FIELDS.flatMap((s) => s.items.map((i) => i.key));
const META_BY_KEY = new Map(FIELDS.flatMap((s) => s.items.map((i) => [i.key, i])));

// 按点号路径从配置里取值。嵌套项（budget.*）在 cfg 里是对象套对象，
// 扁平项直接取；两者都归一成「数字或布尔」，下游比较/校验才不用分支。
function readField(cfg, meta) {
  if (!cfg) return meta.bool ? false : 0;
  let cur = cfg;
  for (const part of String(meta.key).split('.')) cur = cur?.[part];
  if (meta.bool) return cur === true;
  const n = Number(cur);
  return Number.isFinite(n) ? n : 0;
}

function draftFrom(cfg) {
  return ALL_KEYS.reduce((acc, k) => ({ ...acc, [k]: readField(cfg, META_BY_KEY.get(k)) }), {});
}

// 界面单位 → 配置单位。配置一律存毫秒/字节，界面按分钟/秒/MB 展示。
const scaleOf = (meta) => meta.scale || 1;
function toConfig(meta, display) {
  const n = Number(display);
  if (!Number.isFinite(n)) return NaN;
  return Math.round(n * scaleOf(meta));
}

export default function SettingsPage() {
  const [saved, setSaved] = useState(null);
  const [draft, setDraft] = useState(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [saving, setSaving] = useState(false);
  const [errors, setErrors] = useState({});

  const load = useCallback(async () => {
    setLoading(true);
    setLoadError('');
    try {
      const cfg = await api.gatewayConfig();
      setSaved(cfg);
      setDraft(draftFrom(cfg));
      setErrors({});
    } catch (e) {
      // 只 toast 会让页面永久停在「加载设置中」：draft 一直是 null，
      // 下面的早返回把错误态吞掉了，用户没有任何重试入口
      setLoadError(e.message);
      toast.err(e.message);
    }
    finally { setLoading(false); }
  }, []);

  useEffect(() => { load(); }, [load]);

  function setField(key, raw) {
    const meta = FIELDS.flatMap((s) => s.items).find((i) => i.key === key);
    let value = raw;
    if (meta.bool) value = raw;
    else if (raw === '' || raw === '-') value = '';
    else value = toConfig(meta, raw);
    setDraft((prev) => ({ ...prev, [key]: value }));
    // 即时校验：错的立刻标红，不用等到点保存。校验用界面单位，提示才读得懂
    setErrors((prev) => {
      const next = { ...prev };
      const err = value === '' ? '不能为空' : validateField(meta, value / scaleOf(meta));
      if (err) next[key] = err; else delete next[key];
      return next;
    });
  }

  // 嵌套项（budget.*）在 saved 里是 undefined，直接比会把「未改动」判成 dirty，
  // 所以两边都过 readField 归一
  const dirty = draft && saved && ALL_KEYS.some((k) => {
    const meta = META_BY_KEY.get(k);
    const prev = readField(saved, meta);
    return meta.bool ? Boolean(draft[k]) !== prev : Number(draft[k]) !== Number(prev);
  });

  async function save() {
    const patch = {};
    const nextErrors = {};
    for (const meta of FIELDS.flatMap((s) => s.items)) {
      const value = draft[meta.key];
      if (value === '' || value == null || Number.isNaN(value)) {
        nextErrors[meta.key] = '不能为空';
        continue;
      }
      const err = value === '' ? '不能为空' : validateField(meta, Number(value) / scaleOf(meta));
      if (err) { nextErrors[meta.key] = err; continue; }
      // 只提交变化的字段，减少误覆盖并发修改
      const prev = readField(saved, meta);
      const changed = meta.bool ? Boolean(value) !== prev : Number(value) !== Number(prev);
      if (!changed) continue;
      const normalized = meta.bool ? Boolean(value) : Number(value);
      const path = String(meta.key).split('.');
      if (path.length > 1) {
        // 嵌套项按字段累进 patch[budget]；后端做的是部分更新，不会冲掉没传的兄弟字段
        const [group, sub] = path;
        patch[group] = { ...(patch[group] || {}), [sub]: normalized };
      } else {
        patch[meta.key] = normalized;
      }
    }
    if (Object.keys(nextErrors).length > 0) {
      setErrors(nextErrors);
      toast.err('有字段未通过校验，请修正后再保存');
      return;
    }
    if (Object.keys(patch).length === 0) { toast.ok('没有需要保存的改动'); return; }
    setSaving(true);
    try {
      await api.setGatewayConfig(patch);
      // 保存后重读：嵌套项在 saved 里是对象套对象，只把 patch 铺回去补不出
      // budget.* 的路径，dirty 会一直是真、按钮永远亮着
      const cfg = await api.gatewayConfig();
      setSaved(cfg);
      setDraft(draftFrom(cfg));
      toast.ok(`已保存 ${Object.keys(patch).length} 项设置`);
    } catch (e) { toast.err(e.message); }
    finally { setSaving(false); }
  }

  function reset() { setDraft(draftFrom(saved)); setErrors({}); }

  if (loading) return <div className="page"><p>加载设置中…</p></div>;
  if (loadError) {
    return (
      <div className="page">
        <div className="alert err">
          无法读取网关设置：{loadError}
        </div>
        <button className="btn secondary" type="button" onClick={load}>重试</button>
      </div>
    );
  }
  if (!draft) return null;

  return (
    <div className="page settings-page">
      <div className="row between" style={{ marginBottom: 12 }}>
        <h2>网关设置</h2>
        <div className="row">
          <button className="btn secondary" onClick={reset} disabled={!dirty || saving}>还原</button>
          <button className="btn" onClick={save} disabled={!dirty || saving || Object.keys(errors).length > 0}>
            {saving ? '保存中…' : '保存改动'}
          </button>
        </div>
      </div>

      {FIELDS.map((section) => (
        <div key={section.section} className="card compact">
          <div className="settings-section-title">{section.section}</div>
          <div className="form-grid">
            {section.items.map((meta) => (
              <FieldRow
                key={meta.key}
                meta={meta}
                value={draft[meta.key]}
                error={errors[meta.key]}
                onChange={(raw) => setField(meta.key, raw)}
              />
            ))}
          </div>
        </div>
      ))}
    </div>
  );
}

function FieldRow({ meta, value, error, onChange }) {
  const scale = scaleOf(meta);
  const display = value === '' || value == null ? '' : Number(value) / scale;
  return (
    <>
      <label htmlFor={meta.key}>{meta.label}</label>
      <div className="row" style={{ gap: 6, flexWrap: 'nowrap' }}>
        {meta.bool ? (
          <input id={meta.key} type="checkbox" checked={Boolean(value)} onChange={(e) => onChange(e.target.checked)} />
        ) : (
          <>
            <input
              id={meta.key}
              type="number"
              value={display}
              min={meta.min} max={meta.max} step={meta.step || 1}
              className={error ? 'input-err' : ''}
              onChange={(e) => onChange(e.target.value)}
            />
            {meta.unit && <span className="field-unit">{meta.unit}</span>}
          </>
        )}
        {error && <div className="field-err">{error}</div>}
      </div>
      <span className="observe-hint">{meta.hint}</span>
    </>
  );
}

function validateField(meta, value) {
  if (meta.bool) return null;
  if (typeof value !== 'number' || Number.isNaN(value)) return '必须是数字';
  if (meta.int && !Number.isInteger(value)) return '必须是整数';
  if (meta.min != null && value < meta.min) return `不能小于 ${meta.min}`;
  if (meta.max != null && value > meta.max) return `不能大于 ${meta.max}`;
  return null;
}
