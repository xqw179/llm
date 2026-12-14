import { useEffect, useMemo, useRef, useState } from 'react';
import { groupProviders, credentialLabelOf } from '../../providerGroups.js';
import { useFocusTrap } from '../../useFocusTrap.js';

// 新增模型弹窗：填模型 ID，再勾选要挂载的「站点 + 上游模型」，一次建好完整路由。
//
// 候选来自 catalog（/api/catalog 的 by_provider[].models），不再让用户手敲模型名；
// 同一站点可以勾多个不同上游模型 —— 它们是彼此独立的路由条目，各有自己的
// 优先级和健康状态。勾「同网关 ID」表示这条路由不写 upstream_model。
export default function CreateModelDialog({
  draft, providers, routes, catalogById, onIdChange, onTogglePick, onSubmit, onClose,
}) {
  const cardRef = useRef(null);
  const idInputRef = useRef(null);
  useFocusTrap(cardRef, true);
  const idInputId = 'create-model-id';
  const [keyword, setKeyword] = useState('');
  // 默认展开第一个有候选的站点，其余收起：几十个站点的模型全摊开会把弹窗撑成
  // 一屏滚不到底的长列表。
  const [openSites, setOpenSites] = useState(null);

  useEffect(() => {
    const t = requestAnimationFrame(() => idInputRef.current?.focus());
    const onKey = (e) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onKey);
    return () => { cancelAnimationFrame(t); window.removeEventListener('keydown', onKey); };
  }, [onClose]);

  const id = draft.id.trim();
  const dupe = id && routes[id];
  const valid = id && !dupe && !draft.error;
  const picks = draft.picks || [];
  const pickedSet = useMemo(
    () => new Set(picks.map((p) => `${p.provider_id}::${p.upstream_model || ''}`)),
    [picks],
  );

  const kw = keyword.trim().toLowerCase();
  const groups = useMemo(() => groupProviders(providers), [providers]);
  // 预计算每个 provider 的候选：catalog 结果 + 一个「同网关 ID」占位。
  // 有关键字时只留匹配的模型；一个都不匹配的 provider 整块隐藏。
  const sites = useMemo(() => groups.map((g) => ({
    ...g,
    members: g.members.map((m) => {
      const all = catalogById?.[m.id] || [];
      const models = kw ? all.filter((x) => x.toLowerCase().includes(kw)) : all;
      return { provider: m, all, models, hiddenByKeyword: kw && models.length === 0 };
    }),
  })), [groups, catalogById, kw]);

  const visibleSites = sites
    .map((g) => ({ ...g, members: g.members.filter((m) => !m.hiddenByKeyword) }))
    .filter((g) => g.members.length > 0);

  const isOpenSite = (key, index) => (openSites == null ? index === 0 : openSites.has(key));
  function toggleSite(key) {
    setOpenSites((prev) => {
      const base = prev == null ? new Set(visibleSites.length > 0 ? [visibleSites[0].key] : []) : new Set(prev);
      if (base.has(key)) base.delete(key);
      else base.add(key);
      return base;
    });
  }

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <form
        className="modal-card create-model-card"
        ref={cardRef}
        onClick={(e) => e.stopPropagation()}
        onSubmit={onSubmit}
      >
        <div className="create-model-head">
          <h3>新增模型路由</h3>
          <button type="button" className="icon-btn" aria-label="关闭" onClick={onClose}>✕</button>
        </div>
        <p className="create-model-hint">
          填一个模型 ID，再从站点里勾选上游模型。同一站点可以勾多个不同的上游模型，
          它们会成为彼此独立的路由条目（各自的优先级、并发、健康和冷却）。
          不勾任何条目直接创建空路由，之后展开模型手动挂。
        </p>
        <label className="create-model-label" htmlFor={idInputId}>模型 ID</label>
        <input
          id={idInputId}
          ref={idInputRef}
          className={dupe ? 'invalid' : ''}
          placeholder="例如 glm-5.3"
          value={draft.id}
          onChange={(e) => onIdChange(e.target.value)}
          aria-invalid={dupe ? 'true' : 'false'}
        />
        {dupe && <div className="create-model-error">模型 "{id}" 已存在，请换一个</div>}

        <div className="create-model-label create-model-label-row">
          挂载条目 <span className="observe-hint">{picks.length} 已选</span>
          <input
            className="addable-filter create-model-filter"
            placeholder="搜索上游模型…"
            value={keyword}
            onChange={(e) => setKeyword(e.target.value)}
            aria-label="搜索上游模型"
          />
        </div>
        <div className="create-pick-list">
          {visibleSites.map((g, index) => (
            <div key={g.key} className="create-pick-group">
              <button
                type="button"
                className="create-pick-group-head create-pick-group-toggle"
                aria-expanded={isOpenSite(g.key, index)}
                onClick={() => toggleSite(g.key)}
              >
                <span className={`chevron ${isOpenSite(g.key, index) ? 'open' : ''}`} aria-hidden>▶</span>
                <span>{g.name}</span>
                <span className="observe-hint">
                  {g.members.reduce((n, m) => n + m.models.length, 0)} 个候选
                </span>
              </button>
              {isOpenSite(g.key, index) && g.members.map(({ provider: m, all, models }) => {
                const selfKey = `${m.id}::`;
                const credential = credentialLabelOf(m);
                return (
                  <div key={m.id} className="create-pick-provider">
                    <div className="create-pick-provider-head">
                      <span className={`type-chip type-chip--${m.type}`}>{m.type}</span>
                      <span className="create-pick-name">{m.id}</span>
                      <span className="observe-hint">{credential}</span>
                      {!m.enabled && <span className="badge muted">未启用</span>}
                    </div>
                    <label className={`create-pick-item${pickedSet.has(selfKey) ? ' on' : ''}${!m.enabled ? ' disabled' : ''}`}>
                      <input
                        type="checkbox"
                        checked={pickedSet.has(selfKey)}
                        disabled={!m.enabled}
                        onChange={() => onTogglePick(m.id, '')}
                      />
                      <span className="create-pick-model-upstream">同网关模型 ID</span>
                      <span className="observe-hint">不写 upstream_model</span>
                    </label>
                    {models.map((modelId) => {
                      const key = `${m.id}::${modelId}`;
                      const on = pickedSet.has(key);
                      return (
                        <label key={modelId} className={`create-pick-item${on ? ' on' : ''}${!m.enabled ? ' disabled' : ''}`}>
                          <input
                            type="checkbox"
                            checked={on}
                            disabled={!m.enabled}
                            onChange={() => onTogglePick(m.id, modelId)}
                          />
                          <span className="create-pick-model-upstream">{modelId}</span>
                        </label>
                      );
                    })}
                    {all.length === 0 && (
                      <div className="observe-hint create-pick-empty">
                        该站点还没有扫描到模型，先在上面「全站可用模型」里扫描一次；也可以建好后在模型卡里手填上游模型名。
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          ))}
          {providers.length === 0 && <div className="observe-hint">还没有 provider，先去 Providers 页添加</div>}
          {providers.length > 0 && visibleSites.length === 0 && (
            <div className="observe-hint">没有匹配「{keyword}」的上游模型</div>
          )}
        </div>

        <div className="row create-model-actions">
          <span className="observe-hint">
            {valid
              ? (picks.length ? `将创建并挂载 ${picks.length} 条路由` : '将创建空路由')
              : draft.error || '请先填写模型 ID'}
          </span>
          <button type="button" className="btn secondary" onClick={onClose}>取消</button>
          <button type="submit" className="btn" disabled={!valid}>创建路由</button>
        </div>
      </form>
    </div>
  );
}
