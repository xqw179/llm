import { useState, useEffect, Fragment } from 'react';
import { api } from '../api.js';

const PROVIDER_TYPES = ['openai-chat', 'openai-responses', 'anthropic-messages'];
const EMPTY_FORM = { id: '', name: '', type: 'openai-chat', base_url: '', api_key: '', enabled: true };

export default function ProvidersPage() {
  const [providers, setProviders] = useState([]);
  const [form, setForm] = useState(EMPTY_FORM);
  const [editingId, setEditingId] = useState(null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const [duplicatingId, setDuplicatingId] = useState(null);
  const [dupForm, setDupForm] = useState({ id: '', type: '' });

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
    setDupForm({ id: `${p.id}-copy`, type: p.type });
  }

  function cancelDuplicate() {
    setDuplicatingId(null);
    setDupForm({ id: '', type: '' });
  }

  async function submitDuplicate(e) {
    e.preventDefault();
    setError('');
    try {
      // base_url / api_key 由后端直接从原 provider 复制，全程不经过浏览器；
      // 前端只需要传新 id 和（可选）新 type。
      await api.duplicateProvider(duplicatingId, { id: dupForm.id.trim(), type: dupForm.type });
      cancelDuplicate();
      await reload();
    } catch (e) {
      setError(e.message);
    }
  }

  return (
    <div>
      <h2>Providers</h2>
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
            {providers.map((p) => (
              <Fragment key={p.id}>
                <tr>
                  <td>{p.id}</td>
                  <td>{p.name}</td>
                  <td>{p.type}</td>
                  <td style={{ maxWidth: 260, overflow: 'hidden', textOverflow: 'ellipsis' }}>{p.base_url}</td>
                  <td><code>{p.api_key}</code></td>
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

      <div className="card">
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
