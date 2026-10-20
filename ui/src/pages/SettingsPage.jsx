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
];

const ALL_KEYS = FIELDS.flatMap((s) => s.items.map((i) => i.key));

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
      setDraft(ALL_KEYS.reduce((acc, k) => ({ ...acc, [k]: cfg[k] }), {}));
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

  const dirty = draft && saved && ALL_KEYS.some((k) => Number(draft[k]) !== Number(saved[k])
    || Boolean(draft[k]) !== Boolean(saved[k]));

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
      if (Number(value) !== Number(saved[meta.key]) || Boolean(value) !== Boolean(saved[meta.key])) {
        patch[meta.key] = meta.bool ? Boolean(value) : Number(value);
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
      setSaved((prev) => ({ ...prev, ...patch }));
      toast.ok(`已保存 ${Object.keys(patch).length} 项设置`);
    } catch (e) { toast.err(e.message); }
    finally { setSaving(false); }
  }

  function reset() { setDraft(ALL_KEYS.reduce((acc, k) => ({ ...acc, [k]: saved[k] }), {})); setErrors({}); }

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
          <div className="form-grid" style={{ gridTemplateColumns: '150px 170px 1fr' }}>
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
