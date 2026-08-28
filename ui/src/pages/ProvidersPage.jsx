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
function formatBalance(data) {
  if (!data) return '';
  if (data.not_supported) return data.message || '该中转不支持余额查询';
  if (data.note === 'unlimited') return '无限额套餐（上限为占位值，无法显示真实剩余）';
  const cur = data.currency || '';
  const parts = [];
  if (typeof data.balance === 'number') parts.push(`剩余 ${data.balance.toFixed(2)}`);
  if (typeof data.used === 'number') parts.push(`已用 ${data.used.toFixed(2)}`);
  if (typeof data.total === 'number') parts.push(`总额度 ${data.total.toFixed(2)}`);
  return parts.length ? `${parts.join(' · ')} ${cur}` : (data.message || '未返回可用余额信息');
}

function BalanceDetail({ state }) {
  if (state.loading && !state.data) return <span style={{ fontSize: 13, color: 'var(--muted)' }}>查询中…</span>;
  if (state.error) return <span style={{ fontSize: 13, color: 'var(--danger)' }}>{state.error}</span>;
  if (state.data?.not_supported) return <span style={{ fontSize: 13, color: 'var(--muted)' }}>{formatBalance(state.data)}</span>;
  return <span style={{ fontSize: 13, color: state.data?.note === 'unlimited' ? 'var(--muted)' : 'var(--text)' }}>{formatBalance(state.data)}</span>;
}

export default function ProvidersPage() {
  const [providers, setProviders] = useState([]);
  const [form, setForm] = useState(EMPTY_FORM);
  const [editingId, setEditingId] = useState(null);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [loading, setLoading] = useState(false);
  const [duplicatingId, setDuplicatingId] = useState(null);
  const [dupForm, setDupForm] = useState({ id: '', type: '', api_key: '' });
  const [grouped, setGrouped] = useState(() => localStorage.getItem('llgw_group_providers') === '1');
  const [balance, setBalance] = useState({}); // { [providerId]: { loading, data, error } }
  const formRef = useRef(null);

  async function fetchBalance(id) {
    setBalance((prev) => ({ ...prev, [id]: { loading: true, data: prev[id]?.data, error: null } }));
    try {
      const data = await api.providerBalance(id);
      setBalance((prev) => ({ ...prev, [id]: { loading: false, data, error: null } }));
    } catch (e) {
      setBalance((prev) => ({ ...prev, [id]: { loading: false, data: null, error: e.message } }));
    }
  }

  async function copyProviderKey(id) {
    try {
      const { api_key: key } = await api.providerKey(id);
      if (!key) throw new Error('该 provider 未配置 API Key');
      try {
        await navigator.clipboard.writeText(key);
      } catch {
        const textarea = document.createElement('textarea');
        textarea.value = key;
        textarea.style.position = 'fixed';
        textarea.style.opacity = '0';
        document.body.appendChild(textarea);
        textarea.select();
        const copied = document.execCommand('copy');
        document.body.removeChild(textarea);
        if (!copied) throw new Error('复制 API Key 失败');
      }
      setError('');
      setNotice(`已复制 ${id} 的 API Key`);
    } catch (e) {
      setNotice('');
      setError(e.message);
    }
  }

  async function reload() {
    try {
      setProviders(await api.listProviders());
      setError('');
      setNotice('');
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

  function handleProviderAction(action, provider, event) {
    event?.currentTarget?.closest('details')?.removeAttribute('open');
    if (action === 'duplicate') startDuplicate(provider);
    if (action === 'toggle') toggleEnabled(provider);
    if (action === 'balance') fetchBalance(provider.id);
    if (action === 'copy-key') copyProviderKey(provider.id);
    if (action === 'delete') remove(provider.id);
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
    <div className="providers-page">
      <div className="row between">
        <h2>Providers</h2>
        <button className="btn secondary" onClick={toggleGrouped}>{grouped ? '取消类型分组' : '按类型分组'}</button>
      </div>
      <p className="providers-hint">
        同一个中转站如果支持多种协议，用「复制」生成一个新 provider；类型只在分组标题中显示。
      </p>
      {error && <div className="alert err">{error}</div>}
      {notice && <div className="alert ok">{notice}</div>}

      <div className="card providers-card">
        <table>
          <thead>
            <tr><th>ID</th><th>名称</th><th>Base URL</th><th>状态</th><th></th></tr>
          </thead>
          <tbody>
            {displayProviders.map((p, index) => (
              <Fragment key={p.id}>
                {grouped && (index === 0 || displayProviders[index - 1].type !== p.type) && (
                  <tr className={`provider-group-row provider-group-row--${p.type}`}><th colSpan={5}>{p.type}</th></tr>
                )}
                <tr>
                  <td>
                    <span className="row" style={{ gap: 4, flexWrap: 'nowrap' }}>
                      {p.id}
                      <CopyButton text={p.id} title="复制 ID" />
                    </span>
                  </td>
                  <td>{p.name}</td>
                  <td style={{ maxWidth: 360 }}>
                    <span className="row" style={{ gap: 4, flexWrap: 'nowrap' }}>
                      <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{p.base_url}</span>
                      <CopyButton text={p.base_url} title="复制 Base URL" />
                    </span>
                  </td>
                  <td>
                    <span className={`badge ${p.enabled ? 'ok' : 'muted'}`}>{p.enabled ? '启用' : '禁用'}</span>
                  </td>
                  <td>
                    <div className="provider-actions">
                      <button className="btn secondary" onClick={() => startEdit(p)}>编辑</button>
                      <details className="provider-menu">
                        <summary className="icon-btn" aria-label={`打开 ${p.id} 的更多操作`}>⋯</summary>
                        <div className="provider-menu-popover">
                          <button type="button" onClick={(e) => handleProviderAction('duplicate', p, e)}>复制</button>
                          <button type="button" onClick={(e) => handleProviderAction('copy-key', p, e)}>复制 API Key</button>
                          <button type="button" onClick={(e) => handleProviderAction('toggle', p, e)}>{p.enabled ? '禁用' : '启用'}</button>
                          <button type="button" disabled={balance[p.id]?.loading} onClick={(e) => handleProviderAction('balance', p, e)}>{balance[p.id]?.loading ? '查询中…' : '查询余额'}</button>
                          <button type="button" className="danger-text" onClick={(e) => handleProviderAction('delete', p, e)}>删除</button>
                        </div>
                      </details>
                    </div>
                  </td>
                </tr>
                {balance[p.id] && (
                  <tr>
                    <td colSpan={5} style={{ background: 'var(--panel-2)' }}>
                      <BalanceDetail state={balance[p.id]} />
                    </td>
                  </tr>
                )}
                {duplicatingId === p.id && (
                  <tr>
                    <td colSpan={5} style={{ background: 'var(--panel-2)' }}>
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
              <tr><td colSpan={5} style={{ color: 'var(--muted)' }}>暂无 provider，先在下方添加一个</td></tr>
            )}
          </tbody>
        </table>
      </div>

      <div className="card" ref={formRef} style={{ scrollMarginTop: 12 }}>
        <h3 style={{ marginTop: 0 }}>{editingId ? `编辑 provider: ${editingId}` : '新增 provider'}</h3>
        <form onSubmit={submit}>
          {!editingId && <div className="form-grid">
            <label>ID</label>
            <input
              value={form.id}
              onChange={(e) => setForm({ ...form, id: e.target.value })}
              placeholder="merge / xiaoshuiguan / zai-official"
              required
            />
          </div>}
          <div className="form-grid">
            <label>名称</label>
            <input value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} placeholder="展示用名称" />
          </div>
          {!editingId && <div className="form-grid">
            <label>类型</label>
            <select value={form.type} onChange={(e) => setForm({ ...form, type: e.target.value })}>
              {PROVIDER_TYPES.map((t) => <option key={t} value={t}>{t}</option>)}
            </select>
          </div>}
          <div className="form-grid">
            <label>Base URL</label>
            <input
              value={form.base_url}
              onChange={(e) => setForm({ ...form, base_url: e.target.value })}
              placeholder="https://api-gateway.merge.dev/v1"
              required
            />
          </div>
          {!editingId && <div className="form-grid">
            <label>API Key</label>
            <input
              type="password"
              value={form.api_key}
              onChange={(e) => setForm({ ...form, api_key: e.target.value })}
            />
          </div>}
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
