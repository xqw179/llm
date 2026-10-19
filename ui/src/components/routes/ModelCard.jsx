import { groupProviders, credentialLabelOf } from '../../providerGroups.js';
import { goTest } from '../../nav.js';
import CopyButton from '../CopyButton.jsx';
import PopoverMenu from '../PopoverMenu.jsx';

// 单个模型卡：收起态显示路由数/健康分布/当前首选；展开后是路由行列表。
// 所有写操作通过 props 回调上抛，由 RoutesPage 统一落盘。
export default function ModelCard({
  model, list, providers, isOpen,
  healthInfo, activeName, activeHealth,
  expandedSummary, picker,
  upstreamEdit,
  onToggle, onRemove, onGoTest,
  onMove, onMoveToTop, onToggleEnabled, onToggleCooldown,
  onEditUpstream, onSaveUpstream, onCancelUpstream,
  onSaveConcurrency, onSaveCost, onSaveWeight, onRemoveProvider,
  onChooseSite, onChooseProviderEntry,
}) {
  const unusedProviders = providers.filter((p) => !list.some((r) => r.provider_id === p.id));
  const enabledCount = list.filter((r) => r.enabled).length;

  return (
    <div className="card compact model-card">
      <div className="model-header">
        <div
          className="model-heading"
          role="button"
          tabIndex={0}
          aria-expanded={isOpen}
          onClick={onToggle}
          onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onToggle(); } }}
        >
          <span className={`chevron ${isOpen ? 'open' : ''}`}>▶</span>{' '}
          <span className="model-name">{model}</span>
          <span className="model-meta">{list.length} 路由 · {enabledCount} 启用</span>
          <span className="model-health-counts">
            {expandedSummary.ok > 0 && <span className="health-count ok">{expandedSummary.ok} 可用</span>}
            {expandedSummary.cooling > 0 && <span className="health-count cooling">{expandedSummary.cooling} 冷却</span>}
            {expandedSummary.unknown > 0 && <span className="health-count unknown">{expandedSummary.unknown} 未测试</span>}
          </span>
          {activeName ? (
            <span className={`model-active ${activeHealth.className}`} title={`首选 ${activeName}：${activeHealth.label}`}>
              <span className={`dot ${activeHealth.className}`} />
              {activeName}
            </span>
          ) : (
            <span className="model-active none">无可用首选</span>
          )}
        </div>
        <div className="model-actions">
          <CopyButton text={model} title="复制模型 ID" />
          <button className="icon-btn" type="button" title="去测试控制台验证此模型" onClick={(e) => { e.stopPropagation(); onGoTest(model); }}>测</button>
          <button className="icon-btn danger" type="button" title="删除此模型" onClick={(e) => onRemove(model, e)}>✕</button>
        </div>
      </div>
      <div className="route-health-summary">
        {list.map((r) => { const h = healthInfo(model, r.provider_id); return <span key={r.provider_id} title={`${r.provider_id}: ${h.label}${r.enabled ? '' : '（已禁用）'}`}><span className={`dot ${h.className}`} />{!r.enabled ? <s>{r.provider_id}</s> : r.provider_id}</span>; })}
      </div>

      {isOpen && (
        <div className="route-details">
          {list.map((r, i) => {
            const p = providers.find((x) => x.id === r.provider_id);
            const editKey = `${model}::${r.provider_id}`;
            const editing = upstreamEdit[editKey] != null;
            return (
              <div className={`provider-row${p ? '' : ' provider-row-missing'}`} key={r.provider_id}>
                <span className="priority">P{r.priority}</span>
                {Number(r.weight) > 0 && Number(r.weight) !== 1 && (
                  <span className="route-weight" title="同优先级内的抽样权重（越大越容易被先选）">×{r.weight}</span>
                )}
                <span className="route-reorder">
                  <button
                    className="icon-btn route-move-btn"
                    type="button"
                    title="上移（提高优先级）"
                    aria-label="上移"
                    disabled={i === 0}
                    onClick={() => onMove(model, i, -1)}
                  >↑</button>
                  <button
                    className="icon-btn route-move-btn"
                    type="button"
                    title="下移（降低优先级）"
                    aria-label="下移"
                    disabled={i === list.length - 1}
                    onClick={() => onMove(model, i, 1)}
                  >↓</button>
                </span>
                <span className="pname">
                  <span className="route-provider-title">{p ? p.name : 'Provider 已删除'}</span>
                  <span className="route-provider-id">{r.provider_id}</span>
                  {p && <span className="ptype">{p.type} · {credentialLabelOf(p)}</span>}
                </span>
                {editing ? (
                  <input
                    className="upstream-model-edit"
                    autoFocus
                    value={upstreamEdit[editKey]}
                    placeholder={`上游模型名，留空=同 ${model}`}
                    title="Enter 保存，Esc 取消"
                    onChange={(e) => onEditUpstream(editKey, e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') { e.preventDefault(); onSaveUpstream(model, r.provider_id, upstreamEdit[editKey]); }
                      if (e.key === 'Escape') onCancelUpstream(editKey);
                    }}
                    onBlur={() => onCancelUpstream(editKey)}
                  />
                ) : (
                  <button
                    className="upstream-model-chip"
                    type="button"
                    title={`发往该 provider 的上游模型名，点击编辑${r.upstream_model ? '' : '（当前与网关模型 ID 相同）'}`}
                    onClick={() => onEditUpstream(editKey, r.upstream_model || '')}
                  >
                    {r.upstream_model ? <>→ <code>{r.upstream_model}</code></> : <span className="upstream-model-default">同模型 ID</span>}
                  </button>
                )}
                <span className={`badge ${r.enabled ? 'ok' : 'muted'}`}>{r.enabled ? '启用' : '禁用'}</span>
                {r.cooldown_disabled && (
                  <span className="badge warn" title="失败达到阈值也不会自动冷却，始终留在候选里">豁免冷却</span>
                )}
                {(() => { const h = healthInfo(model, r.provider_id); return <span className={`route-health route-health-${h.className}`} title={h.label}><span className={`dot ${h.className}`} /> {h.label}</span>; })()}
                <PopoverMenu summaryAriaLabel={`${model} 在 ${r.provider_id} 上的更多操作`} className="route-actions-popover">
                  <label className="route-limit" title="这条模型路由的最大并发；留空表示不限">
                    并发
                    <input
                      key={`${editKey}:${r.max_concurrency ?? ''}`}
                      className="route-limit-input"
                      type="number"
                      min="1"
                      step="1"
                      defaultValue={r.max_concurrency ?? ''}
                      placeholder="不限"
                      onKeyDown={(e) => { if (e.key === 'Enter') e.currentTarget.blur(); }}
                      onBlur={(e) => {
                        if (String(r.max_concurrency ?? '') !== e.currentTarget.value.trim()) {
                          onSaveConcurrency(model, r.provider_id, e.currentTarget.value);
                        }
                      }}
                    />
                  </label>
                  <label className="route-limit" title="同 priority 内的加权抽样权重。只有权重不同才会随机分摊；全相同则固定按 id 顺序">
                    权重
                    <input
                      key={`${editKey}:weight:${r.weight ?? 1}`}
                      className="route-limit-input"
                      type="number"
                      min="0.1"
                      step="0.1"
                      defaultValue={r.weight ?? 1}
                      onKeyDown={(e) => { if (e.key === 'Enter') e.currentTarget.blur(); }}
                      onBlur={(e) => {
                        if (String(r.weight ?? 1) !== e.currentTarget.value.trim()) {
                          onSaveWeight?.(model, r.provider_id, e.currentTarget.value);
                        }
                      }}
                    />
                  </label>
                  <label className="route-limit" title="这条路由的成本估算（USD/请求），覆盖 provider 级；留空表示继承 provider 配置">
                    成本
                    <input
                      key={`${editKey}:cost:${r.cost_usd ?? ''}`}
                      className="route-limit-input"
                      type="number"
                      min="0"
                      step="0.0001"
                      defaultValue={r.cost_usd ?? ''}
                      placeholder="继承"
                      onKeyDown={(e) => { if (e.key === 'Enter') e.currentTarget.blur(); }}
                      onBlur={(e) => {
                        if (String(r.cost_usd ?? '') !== e.currentTarget.value.trim()) {
                          onSaveCost(model, r.provider_id, e.currentTarget.value);
                        }
                      }}
                    />
                  </label>
                  <button type="button" disabled={i === 0} onClick={() => onMoveToTop(model, r.provider_id)}>置顶</button>
                  <button type="button" disabled={i === 0} onClick={() => onMove(model, i, -1)}>上移</button>
                  <button type="button" disabled={i === list.length - 1} onClick={() => onMove(model, i, 1)}>下移</button>
                  <button type="button" onClick={() => onToggleEnabled(model, r.provider_id)}>{r.enabled ? '禁用' : '启用'}</button>
                  <button
                    type="button"
                    className={r.cooldown_disabled ? 'danger-text' : ''}
                    title={r.cooldown_disabled ? '恢复自动冷却' : '豁免后失败达到阈值也不冷却，始终留在候选里'}
                    onClick={() => onToggleCooldown(model, r.provider_id)}
                  >
                    {r.cooldown_disabled ? '恢复冷却' : '豁免冷却'}
                  </button>
                  <button type="button" className="danger-text" onClick={() => onRemoveProvider(model, r.provider_id)}>移除</button>
                </PopoverMenu>
              </div>
            );
          })}
          {list.length === 0 && (
            <div className="empty-state-inline">还没有 provider，先去 Providers 页添加</div>
          )}
          {(() => {
            if (unusedProviders.length === 0) {
              return list.length > 0 ? <div className="empty-state-inline">该模型已挂载全部站点</div> : null;
            }
            const groups = groupProviders(unusedProviders);
            if (groups.length === 0) {
              return <div className="empty-state-inline">该模型已挂载全部站点</div>;
            }
            const chosenKey = picker[model] || '';
            const chosen = groups.find((g) => g.key === chosenKey);
            return (
              <span className="row route-picker">
                <select
                  className="add-provider-select"
                  value={chosenKey}
                  onChange={(e) => onChooseSite(model, e.target.value, groups)}
                >
                  <option value="">+ 选择站点…</option>
                  {groups.map((g) => {
                    const types = new Set(g.members.map((m) => m.type)).size;
                    return (
                      <option key={g.key} value={g.key}>
                        {g.name} · {g.credentials.length} 个凭据{types > 1 ? ` · ${types} 类型` : ''}
                      </option>
                    );
                  })}
                </select>
                {chosen && chosen.members.length > 1 && (
                  <select
                    className="add-provider-select"
                    value=""
                    onChange={(e) => onChooseProviderEntry(model, e.target.value)}
                  >
                    <option value="">选择类型…</option>
                    {chosen.members.map((m) => {
                      const dup = chosen.members.filter((x) => x.type === m.type).length > 1;
                      const credential = credentialLabelOf(m);
                      return <option key={m.id} value={m.id}>
                        {dup ? `${m.type} (${credential} · ${m.id})` : `${m.type} · ${credential}`}
                      </option>;
                    })}
                  </select>
                )}
              </span>
            );
          })()}
        </div>
      )}
    </div>
  );
}
