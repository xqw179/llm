import { useState, useEffect } from 'react';
import { api } from '../api.js';

export default function RoutesPage() {
  const [routes, setRoutes] = useState({});
  const [providers, setProviders] = useState([]);
  const [newModel, setNewModel] = useState('');
  const [error, setError] = useState('');
  const [expanded, setExpanded] = useState(() => new Set());

  async function reload() {
    try {
      const [r, p] = await Promise.all([api.listRoutes(), api.listProviders()]);
      setRoutes(r);
      setProviders(p);
      setError('');
    } catch (e) {
      setError(e.message);
    }
  }

  useEffect(() => { reload(); }, []);

  function toggleExpanded(model) {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(model)) next.delete(model);
      else next.add(model);
      return next;
    });
  }

  async function addModel(e) {
    e.preventDefault();
    const model = newModel.trim();
    if (!model) return;
    if (routes[model]) { setError(`模型 "${model}" 已存在`); return; }
    try {
      await api.setRoute(model, []);
      setNewModel('');
      setExpanded((prev) => new Set(prev).add(model));
      await reload();
    } catch (e) {
      setError(e.message);
    }
  }

  async function removeModel(model, e) {
    e.stopPropagation();
    if (!confirm(`删除模型路由 "${model}"？`)) return;
    try {
      await api.deleteRoute(model);
      await reload();
    } catch (e) {
      setError(e.message);
    }
  }

  async function addProviderToModel(model, providerId) {
    if (!providerId) return;
    const list = routes[model] || [];
    if (list.some((r) => r.provider_id === providerId)) return;
    const next = [...list, { provider_id: providerId, priority: list.length + 1, enabled: true }];
    try {
      await api.setRoute(model, next);
      await reload();
    } catch (e) {
      setError(e.message);
    }
  }

  async function removeProviderFromModel(model, providerId) {
    const next = (routes[model] || []).filter((r) => r.provider_id !== providerId);
    try {
      await api.setRoute(model, next);
      await reload();
    } catch (e) {
      setError(e.message);
    }
  }

  async function move(model, index, dir) {
    const list = [...(routes[model] || [])];
    const j = index + dir;
    if (j < 0 || j >= list.length) return;
    [list[index], list[j]] = [list[j], list[index]];
    const next = list.map((r, i) => ({ ...r, priority: i + 1 }));
    try {
      await api.setRoute(model, next);
      await reload();
    } catch (e) {
      setError(e.message);
    }
  }

  async function toggleRouteEnabled(model, providerId) {
    const next = (routes[model] || []).map((r) =>
      r.provider_id === providerId ? { ...r, enabled: !r.enabled } : r
    );
    try {
      await api.setRoute(model, next);
      await reload();
    } catch (e) {
      setError(e.message);
    }
  }

  function provider(id) {
    return providers.find((x) => x.id === id);
  }

  const models = Object.keys(routes);

  return (
    <div>
      <h2>Models / Routing</h2>
      <p style={{ color: 'var(--muted)', fontSize: 13, marginTop: -4 }}>
        同一个模型 ID 可配置多个 provider，按优先级依次尝试，失败自动降级到下一个。点模型名展开/收起。
      </p>
      {error && <div className="alert err">{error}</div>}

      <div className="card compact">
        <form className="row" onSubmit={addModel}>
          <input
            placeholder="新增模型 ID，例如 glm-5.3"
            value={newModel}
            onChange={(e) => setNewModel(e.target.value)}
            style={{ flex: 1 }}
          />
          <button className="btn" type="submit">新增</button>
        </form>
      </div>

      {models.map((model) => {
        const list = [...(routes[model] || [])].sort((a, b) => a.priority - b.priority);
        const unusedProviders = providers.filter((p) => !list.some((r) => r.provider_id === p.id));
        const isOpen = expanded.has(model);
        const enabledCount = list.filter((r) => r.enabled).length;

        return (
          <div className="card compact" key={model}>
            <div className="model-header" onClick={() => toggleExpanded(model)}>
              <span>
                <span className={`chevron ${isOpen ? 'open' : ''}`}>▶</span>{' '}
                <span className="model-name">{model}</span>
                <span className="model-meta">{list.length} provider{list.length !== 1 ? 's' : ''} · {enabledCount} 启用</span>
              </span>
              <button className="icon-btn danger" title="删除此模型" onClick={(e) => removeModel(model, e)}>✕</button>
            </div>

            {isOpen && (
              <div style={{ marginTop: 8 }}>
                {list.map((r, i) => {
                  const p = provider(r.provider_id);
                  return (
                    <div className="provider-row" key={r.provider_id}>
                      <span className="priority">{r.priority}</span>
                      <span className="pname">
                        {p ? p.name : r.provider_id}
                        {p && <span className="ptype"> · {p.type}</span>}
                      </span>
                      <span className={`badge ${r.enabled ? 'ok' : 'muted'}`}>{r.enabled ? '启用' : '禁用'}</span>
                      <button className="icon-btn" title="上移" disabled={i === 0} onClick={() => move(model, i, -1)}>↑</button>
                      <button className="icon-btn" title="下移" disabled={i === list.length - 1} onClick={() => move(model, i, 1)}>↓</button>
                      <button className="icon-btn" title={r.enabled ? '禁用' : '启用'} onClick={() => toggleRouteEnabled(model, r.provider_id)}>{r.enabled ? '⏸' : '▶'}</button>
                      <button className="icon-btn danger" title="移除" onClick={() => removeProviderFromModel(model, r.provider_id)}>✕</button>
                    </div>
                  );
                })}
                {list.length === 0 && (
                  <div style={{ color: 'var(--muted)', fontSize: 12, padding: '4px 0' }}>还没有配置任何 provider</div>
                )}
                {unusedProviders.length > 0 && (
                  <select
                    className="add-provider-select"
                    defaultValue=""
                    onChange={(e) => { addProviderToModel(model, e.target.value); e.target.value = ''; }}
                  >
                    <option value="" disabled>+ 添加 provider…</option>
                    {unusedProviders.map((p) => <option key={p.id} value={p.id}>{p.name} ({p.type})</option>)}
                  </select>
                )}
              </div>
            )}
          </div>
        );
      })}
      {models.length === 0 && (
        <div className="card compact" style={{ color: 'var(--muted)' }}>还没有配置任何模型路由，先在上方新增一个模型 ID</div>
      )}
    </div>
  );
}
