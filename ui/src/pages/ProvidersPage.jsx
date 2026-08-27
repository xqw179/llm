import { useState, useEffect, useRef, Fragment } from 'react';
import { api } from '../api.js';
import CopyButton from '../components/CopyButton.jsx';

const PROVIDER_TYPES = ['openai-chat', 'openai-responses', 'anthropic-messages'];
const EMPTY_FORM = { id: '', name: '', type: 'openai-chat', base_url: '', api_key: '', enabled: true };

// 判断脱敏后的显示值是不是"填你的 xxx key"这类占位符，而不是真实凭据。
// 不能只看是否包含 "..."：maskKey() 对任何长度超过 8 的字符串都会生成
// 带 "..." 的掩码形式，占位符文案（比如示例配置里的中文提示）同样会被
// 掩码成 "填你的 ... key" 这种看起来像真实 key 的格式，导致复制按钮误判
// 为可用——这里改成检测真实 API key 几乎不会出现的特征（空格、非 ASCII
// 字符），比单纯看有没有 "..." 更可靠。
function isPlaceholderKey(masked) {
  if (!masked) return true;
  return /[\s\u3000-\u9fff]/.test(masked);
}

export default function ProvidersPage() {
  const [providers, setProviders] = useState([]);
  const [form, setForm] = useState(EMPTY_FORM);
  const [editingId, setEditingId] = useState(null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const [duplicatingId, setDuplicatingId] = useState(null);
  const [dupForm, setDupForm] = useState({ id: '', type: '', api_key: '' });
  const [grouped, setGrouped] = useState(() => localStorage.getItem('llgw_group_providers') === '1');
  const formRef = useRef(null);

  async function reload() {
    try {
      setProviders(await api.listProviders());
      setError('');
    } catch (e) {
      setError(e.message);
    }
  }

  useEffect(() => { reload(); }, []);

  function startEdit(p) {
    setDuplicatingId(null);
    setEditingId(p.id);
    setForm({ ...p, api_key: '' }); // api_key 留空表示不修改
    // 表单在列表下方，编辑顶部的行后要主动滚过去，不然用户找不到去哪了
    requestAnimationFrame(() => formRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' }));
  }

  function cancelEdit() {
    setEditingId(null);
    setForm(EMPTY_FORM);
  }

  async function submit(e) {
    e.preventDefault();
    setLoading(true);
    setError('');
    try {
      if (editingId) {
        await api.updateProvider(editingId, form);
      } else {
        await api.createProvider(form);
      }
      cancelEdit();
      await reload();
    } catch (e) {
      setError(e.message);
    } finally {
      setLoading(false);
    }
  }

  async function remove(id) {
    if (!confirm(`删除 provider "${id}"？同时会从所有 model routes 中移除它。`)) return;
    try {
      await api.deleteProvider(id);
      await reload();
    } catch (e) {
      setError(e.message);
    }
  }

  async function toggleEnabled(p) {
    try {
      await api.updateProvider(p.id, { enabled: !p.enabled });
      await reload();
    } catch (e) {
      setError(e.message);
    }
  }

  function startDuplicate(p) {
    setEditingId(null);
    setDuplicatingId(p.id);
    setDupForm({ id: `${p.id}-copy`, type: p.type, api_key: '' });
  }

  function cancelDuplicate() {
    setDuplicatingId(null);
    setDupForm({ id: '', type: '', api_key: '' });
  }

  async function submitDuplicate(e) {
    e.preventDefault();
    setError('');
    try {
      // base_url / api_key 由后端直接从原 provider 复制，全程不经过浏览器；
      // 前端只需要传新 id、（可选）新 type 和（可选）覆盖用的新 api_key。
      await api.duplicateProvider(duplicatingId, {
        id: dupForm.id.trim(),
        type: dupForm.type,
        ...(dupForm.api_key ? { api_key: dupForm.api_key } : {}),
      });
      cancelDuplicate();
      await reload();
    } catch (e) {
      setError(e.message);
    }
  }

  const displayProviders = grouped
    ? [...providers].sort((a, b) => a.type.localeCompare(b.type) || a.id.localeCompare(b.id))
    : providers;
  function toggleGrouped() {
    setGrouped((value) => {
      const next = !value;
      localStorage.setItem('llgw_group_providers', next ? '1' : '0');
      return next;
    });
  }

  return (
    <div>
      <div className="row between">
        <h2>Providers</h2>
        <button className="btn secondary" onClick={toggleGrouped}>{grouped ? '取消类型分组' : '按类型分组'}</button>
      </div>
      <p style={{ color: 'var(--muted)', fontSize: 13, marginTop: -4 }}>
        同一个中转站如果支持多种协议（比如既能走 openai-chat 又能走 anthropic-messages），
        用「复制」生成一个新 provider，base_url / api_key 会原样带过去，只需改 ID 和类型。
      </p>
      {error && <div className="alert err">{error}</div>}

      <div className="card">
        <table>
          <thead>
            <tr><th>ID</th><th>名称</th><th>类型</th><th>Base URL</th><th>API Key</th><th>状态</th><th></th></tr>
          </thead>
          <tbody>
            {displayProviders.map((p, index) => (
              <Fragment key={p.id}>
                {grouped && (index === 0 || displayProviders[index - 1].type !== p.type) && (
                  <tr className="provider-group-row"><th colSpan={7}>{p.type}</th></tr>
                )}
                <tr>
                  <td>
                    <span className="row" style={{ gap: 4, flexWrap: 'nowrap' }}>
                      {p.id}
                      <CopyButton text={p.id} title="复制 ID" />
                    </span>
                  </td>
                  <td>{p.name}</td>
                  <td>{p.type}</td>
                  <td style={{ maxWidth: 260 }}>
                    <span className="row" style={{ gap: 4, flexWrap: 'nowrap' }}>
                      <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{p.base_url}</span>
                      <CopyButton text={p.base_url} title="复制 Base URL" />
                    </span>
                  </td>
                  <td>
                    <span className="row" style={{ gap: 4, flexWrap: 'nowrap' }}>
                      <code>{p.api_key}</code>
                      <CopyButton text={p.api_key} disabled={isPlaceholderKey(p.api_key)} title="复制显示的脱敏值（真实 key 不经过浏览器，无法在此复制完整值）" />
                    </span>
                  </td>
                  <td>
                    <span className={`badge ${p.enabled ? 'ok' : 'muted'}`}>{p.enabled ? '启用' : '禁用'}</span>
                  </td>
                  <td>
                    <div className="row">
                      <button className="btn secondary" onClick={() => startEdit(p)}>编辑</button>
                      <button className="btn secondary" onClick={() => startDuplicate(p)}>复制</button>
                      <button className="btn secondary" onClick={() => toggleEnabled(p)}>{p.enabled ? '禁用' : '启用'}</button>
                      <button className="btn danger" onClick={() => remove(p.id)}>删除</button>
                    </div>
                  </td>
                </tr>
                {duplicatingId === p.id && (
                  <tr>
                    <td colSpan={7} style={{ background: 'var(--panel-2)' }}>
                      <form className="row" onSubmit={submitDuplicate} style={{ padding: '6px 4px' }}>
                        <span style={{ fontSize: 12, color: 'var(--muted)' }}>复制自 {p.id} →</span>
                        <input
                          placeholder="新 ID，例如 merge-anthropic"
                          value={dupForm.id}
                          onChange={(e) => setDupForm({ ...dupForm, id: e.target.value })}
                          required
                        />
                        <select value={dupForm.type} onChange={(e) => setDupForm({ ...dupForm, type: e.target.value })}>
                          {PROVIDER_TYPES.map((t) => <option key={t} value={t}>{t}</option>)}
                        </select>
                        <input
                          type="password"
                          placeholder="新 API Key，留空沿用原 key"
                          value={dupForm.api_key}
                          onChange={(e) => setDupForm({ ...dupForm, api_key: e.target.value })}
                          style={{ width: 220 }}
                        />
                        <button className="btn" type="submit">确认复制</button>
                        <button className="btn secondary" type="button" onClick={cancelDuplicate}>取消</button>
                      </form>
                    </td>
                  </tr>
                )}
              </Fragment>
            ))}
            {providers.length === 0 && (
              <tr><td colSpan={7} style={{ color: 'var(--muted)' }}>暂无 provider，先在下方添加一个</td></tr>
            )}
          </tbody>
        </table>
      </div>

      <div className="card" ref={formRef} style={{ scrollMarginTop: 12 }}>
        <h3 style={{ marginTop: 0 }}>{editingId ? `编辑 provider: ${editingId}` : '新增 provider'}</h3>
        <form onSubmit={submit}>
          <div className="form-grid">
            <label>ID</label>
            <input
              value={form.id}
              disabled={!!editingId}
              onChange={(e) => setForm({ ...form, id: e.target.value })}
              placeholder="merge / xiaoshuiguan / zai-official"
              required
            />
          </div>
          <div className="form-grid">
            <label>名称</label>
            <input value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} placeholder="展示用名称" />
          </div>
          <div className="form-grid">
            <label>类型</label>
            <select value={form.type} onChange={(e) => setForm({ ...form, type: e.target.value })}>
              {PROVIDER_TYPES.map((t) => <option key={t} value={t}>{t}</option>)}
            </select>
          </div>
          <div className="form-grid">
            <label>Base URL</label>
            <input
              value={form.base_url}
              onChange={(e) => setForm({ ...form, base_url: e.target.value })}
              placeholder="https://api-gateway.merge.dev/v1"
              required
            />
          </div>
          <div className="form-grid">
            <label>API Key</label>
            <input
              type="password"
              value={form.api_key}
              onChange={(e) => setForm({ ...form, api_key: e.target.value })}
              placeholder={editingId ? '留空表示不修改' : ''}
            />
          </div>
          <div className="form-grid">
            <label>启用</label>
            <input type="checkbox" checked={form.enabled} onChange={(e) => setForm({ ...form, enabled: e.target.checked })} />
          </div>
          <div className="row">
            <button className="btn" type="submit" disabled={loading}>{editingId ? '保存修改' : '添加'}</button>
            {editingId && <button className="btn secondary" type="button" onClick={cancelEdit}>取消</button>}
          </div>
        </form>
      </div>
    </div>
  );
}
