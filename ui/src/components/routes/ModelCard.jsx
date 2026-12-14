import { useEffect } from 'react';
import { groupProviders, credentialLabelOf } from '../../providerGroups.js';
import { summarizeRouteChain } from '../../routeChain.js';
import { routeRowKey, describeRouteEntry } from '../../routeIdentity.js';
import CopyButton from '../CopyButton.jsx';
import PopoverMenu from '../PopoverMenu.jsx';

// 单个模型卡：收起态只有一行——模型名 + 各路由的健康胶囊 + 操作。
// 所有写操作通过 props 回调上抛，由 RoutesPage 统一落盘。
//
// 行身份是 provider + upstream_model：同一站点可以出现多行（各自优先级、
// 健康状态、冷却都独立），所以 key / 行内编辑态 / 操作定位一律用
// routeRowKey（带模型前缀，避免两个模型里同站点同上游的行共享编辑草稿）。
export default function ModelCard({
  model, list, providers, catalogById, isOpen,
  healthInfo, picker, upstreamEdit, defaults,
  onToggle, onExpandLoad, onRemove, onGoTest,
  onMove, onMoveToTop, onToggleEnabled, onToggleCooldown,
  onEditUpstream, onSaveUpstream, onCancelUpstream,
  onSaveConcurrency, onSaveCost, onSaveWeight, onRemoveEntry,
  onAddEntry, onPickerChange, onSaveDefaults,
}) {
  // healthInfo 的签名是 (model, providerId, upstream)：路由链只按 (provider, upstream)
  // 查健康，所以这里绑上当前 model。
  const chain = summarizeRouteChain(
    list,
    providers,
    (providerId, upstream) => healthInfo(model, providerId, upstream || ''),
    model,
  );
  const pick = picker || { providerId: '', upstream: '' };
  // 站点分组只为选择器服务：分组标题 + 成员类型。同一个站点可以既挂 openai-chat
  // 又挂 anthropic，两者都可以各自挂多个上游模型。
  const groups = groupProviders(providers);
  const chosenProvider = providers.find((p) => p.id === pick.providerId) || null;
  const upstreamCandidates = chosenProvider ? (catalogById?.[chosenProvider.id] || []) : [];

  // 展开时读一次模型级 defaults（loading 中不重复读由 RoutesPage 保证）。
  // 副作用必须放 effect：渲染期调用会在 StrictMode 下重复触发请求。
  useEffect(() => {
    if (isOpen && defaults == null) onExpandLoad?.();
  }, [isOpen, defaults, onExpandLoad]);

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
          {/* 路由链直接长在这一行上：原来「2 路由 · 2 启用」+ 健康计数 + 「首选 X」
              再加一行 provider 圆点，四处在说同一件事，光这一块就吃掉半屏。 */}
          <span
            className="model-pills"
            title={list.length > 0 ? list.map((r) => describeRouteEntry(model, r)).join(' → ') : undefined}
          >
            {list.length === 0 && <span className="model-pill empty">未挂载站点</span>}
            {chain.items.map((item) => (
              <span
                key={item.key}
                className={[
                  'model-pill',
                  item.enabled ? '' : 'off',
                  item.gone ? 'gone' : '',
                  item.key === chain.activeKey ? 'active' : '',
                ].filter(Boolean).join(' ')}
                title={`${item.provider_id}${item.upstream_model ? ` → ${item.upstream_model}` : ''}：${item.gone
                  ? 'provider 已被删除，请求不会落到这里'
                  : `${item.health.label}${item.enabled ? '' : '（已禁用）'}${item.key === chain.activeKey ? ' · 当前首选' : ''}`}`}
              >
                <span className={`dot ${item.health.className}`} />
                {item.provider_id}
                {item.upstream_model && <span className="model-pill-upstream">→{item.upstream_model}</span>}
              </span>
            ))}
            {chain.allBlocked && (
              <span className="model-pill alert" title="所有路由都已禁用、正在冷却或被鉴权熔断，请求会回退到最早恢复的一条">无可路由</span>
            )}
            {/* 全绿但一直在挂：接口不会报错，冷却也没触发，是比全冷却更隐蔽的失败态。
                只剩一个候选时说「全」是错的——那就是它本人在挂，通常还意味着没有
                fallback 兜底，比多候选全挂更需要补挂站点。 */}
            {chain.atRisk && (
              <span
                className="model-pill alert"
                title={chain.usable === 1
                  ? '仅剩的这个候选还能发请求，但它正在连续失败，调用大概率失败。建议先排查该上游，或补挂其它站点作 fallback。'
                  : `${chain.usable} 个候选都还能发请求，但每一条都在连续失败，实际调用大概率失败。建议补挂其它站点，或先排查上游。`}
              >
                {chain.usable === 1 ? '唯一候选在失败' : '候选全在失败'}
              </span>
            )}
          </span>
        </div>
        <div className="model-actions">
          <CopyButton text={model} title="复制模型 ID" />
          <button className="icon-btn" type="button" title="去测试控制台验证此模型" onClick={(e) => { e.stopPropagation(); onGoTest(model); }}>测</button>
          <button className="icon-btn danger" type="button" title="删除此模型" onClick={(e) => onRemove(model, e)}>✕</button>
        </div>
      </div>

      {isOpen && (
        <div className="route-details">
          {defaults?.supported && (
            <label className="route-defaults" title="仅作用于 OpenAI Chat / Responses 上游；Anthropic thinking 不受影响。默认「不设置」跟随机型与客户端。">
              默认思考强度
              <select
                className="route-defaults-select"
                value={defaults.value || ''}
                disabled={defaults.saving}
                onChange={(e) => onSaveDefaults?.(model, e.target.value)}
              >
                <option value="">不设置</option>
                <option value="low">low</option>
                <option value="medium">medium</option>
                <option value="high">high</option>
                {/* 服务端还接受 none/minimal（兼容面）。读到这类值时补一个只读选项，
                    否则 select 会显示成「不设置」，让人以为配置丢了。 */}
                {defaults.value && !['low', 'medium', 'high'].includes(defaults.value) && (
                  <option value={defaults.value}>{defaults.value}</option>
                )}
              </select>
              {defaults.saving && <span className="observe-hint">保存中…</span>}
              {!defaults.saving && defaults.error && <span className="route-defaults-error">{defaults.error}</span>}
            </label>
          )}
          {list.map((r, i) => {
            const p = providers.find((x) => x.id === r.provider_id);
            const editKey = routeRowKey(model, r);
            const editing = upstreamEdit[editKey] != null;
            // 行内编辑上游模型时的候选来自该站点自己的 catalog（不是选择器里选中的站点）
            const rowCandidates = catalogById?.[r.provider_id] || [];
            const listId = `upstream-options-${editKey}`;
            return (
              <div className={`provider-row${p ? '' : ' provider-row-missing'}`} key={editKey}>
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
                    onClick={() => onMove(model, editKey, -1)}
                  >↑</button>
                  <button
                    className="icon-btn route-move-btn"
                    type="button"
                    title="下移（降低优先级）"
                    aria-label="下移"
                    disabled={i === list.length - 1}
                    onClick={() => onMove(model, editKey, 1)}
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
                    list={rowCandidates.length > 0 ? listId : undefined}
                    value={upstreamEdit[editKey]}
                    placeholder={`上游模型名，留空=同 ${model}`}
                    title="Enter 保存，Esc 取消"
                    onChange={(e) => onEditUpstream(editKey, e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') { e.preventDefault(); onSaveUpstream(model, editKey, upstreamEdit[editKey]); }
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
                {rowCandidates.length > 0 && (
                  <datalist id={listId}>
                    {rowCandidates.map((m) => <option key={m} value={m} />)}
                  </datalist>
                )}
                <span className={`badge ${r.enabled ? 'ok' : 'muted'}`}>{r.enabled ? '启用' : '禁用'}</span>
                {r.cooldown_disabled && (
                  <span className="badge warn" title="失败达到阈值也不会自动冷却，始终留在候选里">豁免冷却</span>
                )}
                {(() => {
                  const h = healthInfo(model, r.provider_id, r.upstream_model || '');
                  return <span className={`route-health route-health-${h.className}`} title={h.label}><span className={`dot ${h.className}`} /> {h.label}</span>;
                })()}
                <PopoverMenu summaryAriaLabel={`${describeRouteEntry(model, r)} 的更多操作`} className="route-actions-popover">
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
                          onSaveConcurrency(model, editKey, e.currentTarget.value);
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
                          onSaveWeight?.(model, editKey, e.currentTarget.value);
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
                          onSaveCost(model, editKey, e.currentTarget.value);
                        }
                      }}
                    />
                  </label>
                  <button type="button" disabled={i === 0} onClick={() => onMoveToTop(model, editKey)}>置顶</button>
                  <button type="button" disabled={i === 0} onClick={() => onMove(model, editKey, -1)}>上移</button>
                  <button type="button" disabled={i === list.length - 1} onClick={() => onMove(model, editKey, 1)}>下移</button>
                  <button type="button" onClick={() => onToggleEnabled(model, editKey)}>{r.enabled ? '禁用' : '启用'}</button>
                  <button
                    type="button"
                    className={r.cooldown_disabled ? 'danger-text' : ''}
                    title={r.cooldown_disabled ? '恢复自动冷却' : '豁免后失败达到阈值也不冷却，始终留在候选里'}
                    onClick={() => onToggleCooldown(model, editKey)}
                  >
                    {r.cooldown_disabled ? '恢复冷却' : '豁免冷却'}
                  </button>
                  <button type="button" className="danger-text" onClick={() => onRemoveEntry(model, editKey)}>移除</button>
                </PopoverMenu>
              </div>
            );
          })}
          {list.length === 0 && providers.length === 0 && (
            <div className="empty-state-inline">还没有 provider，先去 Providers 页添加</div>
          )}
          {(() => {
            if (providers.length === 0) return null;
            // 不再按「站点已挂过就排除」过滤：同一站点可以再挂一个不同的上游模型。
            const canPick = Boolean(pick.providerId);
            return (
              <span className="row route-picker">
                <select
                  className="add-provider-select"
                  value={pick.providerId}
                  onChange={(e) => onPickerChange({ providerId: e.target.value, upstream: '' })}
                  aria-label="选择要挂载的站点"
                >
                  <option value="">+ 选择站点…</option>
                  {groups.map((g) => (
                    <optgroup key={g.key} label={`${g.name} · ${g.credentials.length} 个凭据`}>
                      {g.members.map((m) => {
                        const dup = g.members.filter((x) => x.type === m.type).length > 1;
                        const credential = credentialLabelOf(m);
                        return (
                          <option key={m.id} value={m.id}>
                            {dup ? `${m.type} (${credential} · ${m.id})` : `${m.type} · ${credential}`}
                          </option>
                        );
                      })}
                    </optgroup>
                  ))}
                </select>
                {canPick && (
                  <>
                    {upstreamCandidates.length > 0 ? (
                      <select
                        className="add-provider-select add-upstream-select"
                        value={pick.upstream || ''}
                        onChange={(e) => onPickerChange({ upstream: e.target.value })}
                        aria-label="选择上游模型"
                      >
                        <option value="">上游模型：同网关 ID（{model}）</option>
                        {upstreamCandidates.map((m) => <option key={m} value={m}>{m}</option>)}
                      </select>
                    ) : (
                      <input
                        className="add-upstream-input"
                        aria-label="上游模型名"
                        placeholder={`上游模型名，留空=同 ${model}`}
                        value={pick.upstream || ''}
                        onChange={(e) => onPickerChange({ upstream: e.target.value })}
                      />
                    )}
                    <button
                      className="btn secondary"
                      type="button"
                      onClick={() => onAddEntry(model, pick.providerId, pick.upstream || '')}
                    >
                      挂载
                    </button>
                    {upstreamCandidates.length === 0 && (
                      <span className="observe-hint">该站点还没有扫描结果，可手填上游模型名，或先在页面顶部扫描。</span>
                    )}
                  </>
                )}
              </span>
            );
          })()}
        </div>
      )}
    </div>
  );
}
