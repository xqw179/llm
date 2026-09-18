import { PROVIDER_TYPES, idForType, stripTypeSuffix } from '../providerGroups.js';
import CopyButton from './CopyButton.jsx';

// 站点卡片里没有行内表单的宿主行，补齐协议要走通用新增弹窗，这里算派生 id
function baseIdOf(memberId) {
  return stripTypeSuffix(memberId);
}

// 站点卡片：一个中转站一张卡，站内的多个协议条目（openai-chat / responses /
// anthropic）平铺在卡内。比表格直观的地方在于：站点身份、协议覆盖情况、
// 缺哪种协议一眼可见，不用在行间跳跃拼凑。
// provider 操作（编辑/启停/复制/添加类型/删除）沿用父组件的回调，避免
// 在卡片里重做一套状态机。
function TypeEntry({ p, onEdit, onAction }) {
  const missing = p.__missing || [];
  return (
    <div className={`site-entry${p.enabled ? '' : ' site-entry-disabled'}`}>
      <span className={`type-chip type-chip--${p.type}`}>{p.type}</span>
      <code className="site-entry-id">{p.id}</code>
      <span className={`badge ${p.enabled ? 'ok' : 'muted'}`}>{p.enabled ? '启用' : '禁用'}</span>
      {p.cost_usd != null && <span className="site-entry-cost">${Number(p.cost_usd).toFixed(4)}</span>}
      <div className="site-entry-actions">
        <button className="btn secondary" type="button" onClick={() => onEdit(p)}>编辑</button>
        <details className="provider-menu">
          <summary className="icon-btn" aria-label={`打开 ${p.id} 的更多操作`}>⋯</summary>
          <div className="provider-menu-popover">
            <button type="button" onClick={(e) => onAction('toggle', p, e)}>{p.enabled ? '禁用' : '启用'}</button>
            <button type="button" onClick={(e) => onAction('duplicate', p, e)}>复制</button>
            <button
              type="button"
              disabled={missing.length === 0}
              title={missing.length === 0 ? '该站点已覆盖全部三种类型' : `补齐：${missing.join(' / ')}`}
              onClick={(e) => onAction('add-type', p, e)}
            >
              添加类型
            </button>
            <button type="button" onClick={(e) => onAction('copy-key', p, e)}>复制 API Key</button>
            <button type="button" onClick={(e) => onAction('balance', p, e)}>查询余额</button>
            <button type="button" className="danger-text" onClick={(e) => onAction('delete', p, e)}>删除</button>
          </div>
        </details>
      </div>
    </div>
  );
}

export default function SiteCards({ groups, onEdit, onAction, onQuickAddType }) {
  if (groups.length === 0) {
    return <div className="list-state">没有匹配的 provider，请调整搜索或状态筛选。</div>;
  }
  return (
    <div className="site-cards">
      {groups.map((g) => (
        <div key={g.key} className="card site-card">
          <div className="site-card-head">
            <div className="row between" style={{ flexWrap: 'nowrap' }}>
              <span className="row" style={{ flexWrap: 'nowrap', gap: 8, minWidth: 0 }}>
                <strong className="site-card-name">{g.name}</strong>
                <span className="site-card-url">{g.baseUrl}</span>
                <CopyButton text={g.baseUrl} title="复制 Base URL" />
              </span>
              <span className="site-card-count">{g.members.length} 个条目</span>
            </div>
          </div>
          {g.credentials.map((c) => (
            <div key={c.key} className="site-credential">
              <div className="site-credential-label">
                <span>{c.label}</span>
                <span className="site-credential-meta">{c.members.length} 个协议</span>
              </div>
              {c.members.map((p) => (
                <TypeEntry key={p.id} p={{ ...p, __missing: p.__missing || [] }} onEdit={onEdit} onAction={onAction} />
              ))}
            </div>
          ))}
          {/* 站点级缺失协议：整站都没覆盖的类型在此提示。站点视图没有可挂载
              的行内表单（那是表格视图的宿主行），这里打开新增弹窗并预填
              站点 base_url 与派生 id，与「添加类型」语义一致但走通用表单 */}
          {g.__missingSite && g.__missingSite.length > 0 && (
            <div className="site-missing">
              <span className="site-missing-label">未覆盖协议：</span>
              {g.__missingSite.map((t) => (
                <button
                  key={t}
                  className="btn secondary site-missing-btn"
                  type="button"
                  title={`以 ${idForType(baseIdOf(g.members[0].id), t)} 为 id 新建 ${t}`}
                  onClick={() => onQuickAddType(g, t)}
                >
                  + {t}
                </button>
              ))}
            </div>
          )}
        </div>
      ))}
    </div>
  );
}
