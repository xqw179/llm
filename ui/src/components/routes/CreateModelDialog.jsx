import { useEffect, useRef } from 'react';
import { groupProviders } from '../../providerGroups.js';
import { useFocusTrap } from '../../useFocusTrap.js';

// 新增模型弹窗：填模型 ID，顺手勾上要挂载的站点（同类型互斥），一次建好
// 完整路由。旧的内联输入框只能建空路由，挂站点得再展开模型逐个选。
export default function CreateModelDialog({ draft, providers, routes, onIdChange, onTogglePick, onSubmit, onClose }) {
  const cardRef = useRef(null);
  const idInputRef = useRef(null);
  useFocusTrap(cardRef, true);
  const idInputId = 'create-model-id';

  useEffect(() => {
    const t = requestAnimationFrame(() => idInputRef.current?.focus());
    const onKey = (e) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onKey);
    return () => { cancelAnimationFrame(t); window.removeEventListener('keydown', onKey); };
  }, [onClose]);

  const id = draft.id.trim();
  const dupe = id && routes[id];
  const valid = id && !dupe;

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
          填一个模型 ID，再勾选要挂载的站点。同类型只能挂一个（协议不同则可共存）。不勾直接创建空路由，之后展开模型手动挂。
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

        <div className="create-model-label">挂载站点 <span className="observe-hint">{draft.picked.length} 已选</span></div>
        <div className="create-pick-list">
          {groupProviders(providers).map((g) => (
            <div key={g.key} className="create-pick-group">
              <div className="create-pick-group-head">{g.name}</div>
              {g.members.map((m) => {
                const on = draft.picked.includes(m.id);
                return (
                  <label key={m.id} className={`create-pick-item${on ? ' on' : ''}${!m.enabled ? ' disabled' : ''}`}>
                    <input
                      type="checkbox"
                      checked={on}
                      disabled={!m.enabled}
                      onChange={() => onTogglePick(m.id)}
                    />
                    <span className={`type-chip type-chip--${m.type}`}>{m.type}</span>
                    <span className="create-pick-name">{m.id}</span>
                    {!m.enabled && <span className="badge muted">未启用</span>}
                  </label>
                );
              })}
            </div>
          ))}
          {providers.length === 0 && <div className="observe-hint">还没有 provider，先去 Providers 页添加</div>}
        </div>

        <div className="row create-model-actions">
          <span className="observe-hint">
            {valid ? (draft.picked.length ? `将创建并挂载 ${draft.picked.length} 个站点` : '将创建空路由') : '请先填写模型 ID'}
          </span>
          <button type="button" className="btn secondary" onClick={onClose}>取消</button>
          <button type="submit" className="btn" disabled={!valid}>创建路由</button>
        </div>
      </form>
    </div>
  );
}
