import { useState } from 'react';
import { idForType, stripTypeSuffix, summarizeHealth } from '../providerGroups.js';
import { formatCost } from '../tokenUsage.js';
import CopyButton from './CopyButton.jsx';
import PopoverMenu from './PopoverMenu.jsx';

// 站点卡片里没有行内表单的宿主行，补齐协议要走通用新增弹窗，这里算派生 id
function baseIdOf(memberId) {
  return stripTypeSuffix(memberId);
}

// 协议名到色点的短标签：卡片折叠时只留三个点，靠颜色区分协议覆盖情况。
// 与 .type-chip--* 的配色保持一致，避免同一概念两套颜色。
const TYPE_DOT = {
  'openai-chat': { cls: 'chat', short: 'chat' },
  'openai-responses': { cls: 'resp', short: 'resp' },
  'anthropic-messages': { cls: 'anth', short: 'anth' },
};

// provider 操作（编辑/启停/复制/添加类型/删除）沿用父组件的回调，避免
// 在卡片里重做一套状态机。
function TypeEntry({ p, selectionBox, onEdit, onAction }) {
  const missing = p.__missing || [];
  return (
    <div className={`site-entry${p.enabled ? '' : ' site-entry-disabled'}`}>
      {selectionBox([p], `选择 provider ${p.id}`)}
      <span className={`type-chip type-chip--${p.type}`}>{p.type}</span>
      <code className="site-entry-id">{p.id}</code>
      <span className={`badge ${p.enabled ? 'ok' : 'muted'}`}>{p.enabled ? '启用' : '禁用'}</span>
      {p.cost_usd != null && <span className="site-entry-cost">{formatCost(p.cost_usd)}</span>}
      <div className="site-entry-actions">
        <button className="btn secondary" type="button" onClick={() => onEdit(p)}>编辑</button>
        <PopoverMenu summaryAriaLabel={`打开 ${p.id} 的更多操作`}>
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
          {/* 站点视图此前没有解除熔断的入口：卡片摘要只能显示一个红点，
              要解只能切到表格视图或去健康页。菜单里补上，与表格视图一致。 */}
          {p.auth_blocked && (
            <button
              type="button"
              title="只清掉鉴权失败计数与熔断，保留成功率、延迟等实测统计"
              onClick={(e) => onAction('unblock', p, e)}
            >
              解除鉴权熔断
            </button>
          )}
          <button type="button" className="danger-text" onClick={(e) => onAction('delete', p, e)}>删除</button>
        </PopoverMenu>
      </div>
    </div>
  );
}

// 站点卡片：一个中转站一张卡。折叠态只留一行摘要（健康点、站名、协议色点、
// 成功率），点开展开协议明细。这样一屏能看十几张卡——之前每张卡把三条协议行
// 和四五个按钮全摊开，25 张卡铺出 214 个可点元素，扫视成本高得离谱。
// 一次只展开一张：展开是为了改配置，不是为了同时看两张卡的细节。
function SiteCard({ g, healthById, selectionBox, open, onToggle, onEdit, onAction, onQuickAddType }) {
  const health = summarizeHealth(g.members, healthById);
  const enabledCount = g.members.filter((m) => m.enabled).length;
  return (
    <div className={`card site-card${open ? ' site-card-open' : ''}`}>
      <div className="site-card-summary">
        {selectionBox(g.members, `选择站点 ${g.name} 的 ${g.members.length} 个匹配项`)}
        <button
          type="button"
          className="site-card-head"
          aria-expanded={open}
          onClick={onToggle}
          title={open ? '收起明细' : '展开协议明细'}
        >
          <span className={`health-dot health-dot--${health.tone}`} title={health.title} aria-label={health.title} />
          <strong className="site-card-name">{g.name}</strong>
          <span className="site-proto-dots">
            {g.members.map((p) => (
              <i
                key={p.id}
                className={`proto-dot proto-dot--${TYPE_DOT[p.type]?.cls || 'chat'}${p.enabled ? '' : ' proto-dot-off'}`}
                title={`${p.type} · ${p.id} · ${p.enabled ? '启用' : '停用'}`}
              />
            ))}
          </span>
          <span className={`site-health-text site-health-text--${health.tone}`}>{health.text}</span>
          <span className="site-card-count">
            {enabledCount < g.members.length ? `${enabledCount}/${g.members.length} 协议` : `${g.members.length} 协议`}
          </span>
          <span className="site-card-chevron" aria-hidden="true">{open ? '▾' : '▸'}</span>
        </button>
      </div>

      {open && (
        <div className="site-card-body">
          <div className="site-card-urlrow">
            <span className="site-card-url">{g.baseUrl}</span>
            <CopyButton text={g.baseUrl} title="复制 Base URL" />
          </div>
          {g.credentials.map((c) => (
            <div key={c.key} className="site-credential">
              <div className="site-credential-label">
                <span className={c.group ? 'credential-group' : ''}>{c.group ? `分组 · ${c.group}` : c.label}</span>
                <span className="site-credential-meta">{c.members.length} 个协议</span>
              </div>
              {c.members.map((p) => (
                <TypeEntry key={p.id} p={p} selectionBox={selectionBox} onEdit={onEdit} onAction={onAction} />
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
      )}
    </div>
  );
}

export default function SiteCards({ groups, healthById, selectionBox, onEdit, onAction, onQuickAddType }) {
  const [openKey, setOpenKey] = useState(null);
  if (groups.length === 0) {
    return <div className="list-state">没有匹配的 provider，请调整搜索或状态筛选。</div>;
  }
  return (
    <div className="site-cards">
      {groups.map((g) => (
        <SiteCard
          key={g.key}
          g={g}
          selectionBox={selectionBox}
          healthById={healthById}
          open={openKey === g.key}
          onToggle={() => setOpenKey((prev) => (prev === g.key ? null : g.key))}
          onEdit={onEdit}
          onAction={onAction}
          onQuickAddType={onQuickAddType}
        />
      ))}
    </div>
  );
}
