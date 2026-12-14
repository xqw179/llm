import { useState, useEffect, useRef, Fragment } from 'react';
import { api } from '../api.js';
import {
  PROVIDER_TYPES, plannedCreates, idForType, stripTypeSuffix,
  groupProviders, missingTypes, buildSiteSections,
} from '../providerGroups.js';
import { toast } from '../toast.jsx';
import { confirmAction } from '../confirm.jsx';
import { useFocusTrap } from '../useFocusTrap.js';
import { formatCost } from '../tokenUsage.js';
import CopyButton from '../components/CopyButton.jsx';
import SiteCards from '../components/SiteCards.jsx';
import PopoverMenu from '../components/PopoverMenu.jsx';
import { EMPTY_FORM, formSnapshot, formFromProvider } from '../providerForm.js';

// 熔断剩余时间：只给一个粗粒度的人话刻度，秒级精度对运维没意义
function formatRemaining(ms) {
  const total = Number(ms);
  if (!Number.isFinite(total) || total <= 0) return '';
  const minutes = Math.max(1, Math.round(total / 60000));
  if (minutes < 60) return `${minutes} 分钟`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest ? `${hours} 小时 ${rest} 分` : `${hours} 小时`;
}

// 与后端 PUT 校验同规则：合法 URL 且必须是 http/https
function isHttpUrl(s) {
  try {
    const u = new URL(s);
    return (u.protocol === 'http:' || u.protocol === 'https:')
      && !u.username && !u.password && !u.search && !u.hash;
  } catch {
    return false;
  }
}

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
  if (state.loading && !state.data) return <span className="balance-detail balance-detail-muted">查询中…</span>;
  if (state.error) return <span className="balance-detail balance-detail-error">{state.error}</span>;
  if (state.data?.not_supported) return <span className="balance-detail balance-detail-muted">{formatBalance(state.data)}</span>;
  return <span className={`balance-detail ${state.data?.note === 'unlimited' ? 'balance-detail-muted' : ''}`}>{formatBalance(state.data)}</span>;
}

export default function ProvidersPage() {
  const [providers, setProviders] = useState([]);
  const [form, setForm] = useState(EMPTY_FORM);
  const [selectedTypes, setSelectedTypes] = useState(['openai-chat']);
  const [editingId, setEditingId] = useState(null);
  // 编辑已有 provider 时，key 输入框留空表示「不修改」。这里单独记一份当前
  // key 的掩码/来源，供 placeholder 与提示文案使用 —— form.api_key 会被清空，
  // 拿它当提示会显示成「当前为空」。
  const [editKeyHint, setEditKeyHint] = useState(null);
  // error 只服务弹窗内的表单校验/提交失败；行级操作的成败走全局 toast
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const [duplicatingId, setDuplicatingId] = useState(null);
  const [dupForm, setDupForm] = useState({ id: '', type: '', api_key: '', group: '' });
  // 行内「添加类型」：addTypeFor = 展开中的行 id；form.base 是剥掉类型后缀后的
  // 站点基 id,autoId 记录最近一次自动派生的 id，用户没改过 (id === autoId) 时
  // 切换类型就跟着重派生，改过就不再覆盖。
  const [addTypeFor, setAddTypeFor] = useState(null);
  const [addTypeForm, setAddTypeForm] = useState({ id: '', type: '', base: '', autoId: '' });
  // 列表视图：site（默认，站点卡片）/ none（平铺表格）/ type（按类型分组）。
  // 站点卡片是最直观的：站点身份、协议覆盖、缺哪种协议一眼可见。
  // 老版本存过 '1'（按类型）/'0'（不分组），进来时迁移。
  const [view, setView] = useState(() => {
    const stored = localStorage.getItem('llgw_group_providers');
    return stored === '1' || stored === 'type' ? 'type' : stored === '0' || stored === 'none' ? 'none' : 'site';
  });
  function changeView(next) {
    setView(next);
    localStorage.setItem('llgw_group_providers', next);
  }
  const [balance, setBalance] = useState({}); // { [providerId]: { loading, data, error } }
  const [providerFilter, setProviderFilter] = useState('');
  const [providerStatus, setProviderStatus] = useState('all');
  const [selectedIds, setSelectedIds] = useState(() => new Set());
  const [deleting, setDeleting] = useState(false);
  const [listLoading, setListLoading] = useState(true);
  const [listError, setListError] = useState('');
  // { [providerId]: { successes, failures, latencySum, latencyN, cooling } }
  const [healthById, setHealthById] = useState({});
  // 分节折叠：undefined 表示用分节自带的默认值（停用区默认收起）
  const [sectionOverrides, setSectionOverrides] = useState({});
  // 新增/编辑表单做成了弹窗，editingId 区分两种模式，null 时表单也是空白的
  const [formOpen, setFormOpen] = useState(false);
  const firstFieldRef = useRef(null);
  const modalCardRef = useRef(null);
  const reloadSeq = useRef(0);
  useFocusTrap(modalCardRef, formOpen);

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
      toast.ok(`已复制 ${id} 的 API Key`);
    } catch (e) {
      toast.err(e.message);
    }
  }

  // 健康度按 provider 汇总：卡片摘要要显示「成功/失败/平均延迟」，不点进观测页
  // 也能判断哪个站现在有问题。取不到就降级成「暂无调用记录」，不影响列表本身。
  async function loadHealth() {
    try {
      const list = await api.health();
      const map = {};
      for (const e of list || []) {
        const cur = map[e.provider_id]
          || { successes: 0, failures: 0, latencySum: 0, latencyN: 0, cooling: false };
        cur.successes += Number(e.successes) || 0;
        cur.failures += Number(e.failures) || 0;
        const lat = Number(e.ewma_latency_ms) || 0;
        if (lat > 0) {
          cur.latencySum += lat;
          cur.latencyN += 1;
        }
        if (e.state === 'cooling' || (Number(e.cooldown_until) || 0) > Date.now()) cur.cooling = true;
        map[e.provider_id] = cur;
      }
      setHealthById(map);
    } catch {
      // 健康快照读不到只是少一路信息，不该让 provider 列表报错
    }
  }

  async function reload() {
    const seq = ++reloadSeq.current;
    setListLoading(true);
    try {
      const next = await api.listProviders();
      if (seq !== reloadSeq.current) return;
      setProviders(next);
      setSelectedIds((prev) => new Set(next.filter((p) => prev.has(p.id)).map((p) => p.id)));
      setListError('');
      loadHealth();
    } catch (e) {
      if (seq !== reloadSeq.current) return;
      setListError(e.message);
      toast.err(e.message);
    } finally {
      if (seq === reloadSeq.current) setListLoading(false);
    }
  }

  useEffect(() => { reload(); }, []);

  // 编辑模式的「打开时基线」：用来判断用户是否真的改过东西。以前点 Esc、
  // 点遮罩、点取消都会直接丢弃表单——刚粘完一条几百字符的 key，手一抖点了
  // 遮罩就全没了，而且没有任何提示。
  const [editBaseline, setEditBaseline] = useState('');
  const cancelPendingRef = useRef(false);

  function startEdit(p) {
    setDuplicatingId(null);
    setAddTypeFor(null);
    setEditingId(p.id);
    // 只取表单字段：p 里还混着 auth_blocked / remaining_ms / __missing 这类
    // 列表派生值和视图标记，整个展开进 form 就会随 PUT 一起回传给服务端。
    // （后端现在有白名单兜底，前端也不该主动递垃圾。）
    const next = formFromProvider(p);
    setForm(next);
    setEditBaseline(formSnapshot(next));
    setEditKeyHint({ mask: p.api_key, source: p.api_key_source, variable: p.api_key_variable });
    setFormOpen(true);
  }

  // 真正的关闭动作：不询问，直接清空。内部使用（提交成功后、切换到新增/
  // 添加类型等明确意图的场景），Esc/遮罩/取消按钮走 cancelEdit。
  function closeForm() {
    setEditingId(null);
    setForm(EMPTY_FORM);
    setEditBaseline('');
    setEditKeyHint(null);
    setSelectedTypes(['openai-chat']);
    setFormOpen(false);
  }

  async function cancelEdit() {
    // 确认框自己也监听 Esc。若不加锁，在「放弃修改？」上按 Esc 会再排一个
    // 一模一样的确认框，用户得连按两次才关得掉。
    if (cancelPendingRef.current) return false;
    if (formOpen && editingId && formSnapshot(form) !== editBaseline) {
      cancelPendingRef.current = true;
      let ok = false;
      try {
        ok = await confirmAction({
          title: '放弃未保存的修改',
          message: `provider "${editingId}" 的修改还没有保存，确定关闭？`,
          confirmText: '放弃修改',
          cancelText: '继续编辑',
          danger: true,
        });
      } finally {
        cancelPendingRef.current = false;
      }
      if (!ok) return false; // 继续编辑：什么都不动，弹窗保持打开
    }
    closeForm();
    return true;
  }
  // Esc 的监听只注册一次（依赖 formOpen），闭包会抓住打开那一刻的 form，
  // 脏检查永远拿初始值比 —— 用 ref 转发到最新一次渲染的 cancelEdit。
  const cancelEditRef = useRef(null);
  cancelEditRef.current = cancelEdit;

  function openAdd() {
    closeForm();
    setError('');
    setFormOpen(true);
  }

  // 弹窗打开时 Esc 关闭（脏检查在 cancelEdit 里，回退到 continue-editing 时
  // 弹窗保持打开）
  useEffect(() => {
    if (!formOpen) return;
    const onKey = (e) => { if (e.key === 'Escape') cancelEditRef.current?.(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [formOpen]);

  // 弹窗打开时把焦点放进第一个输入框（新增是 ID，编辑是名称），省一次点击
  useEffect(() => {
    if (!formOpen) return;
    const t = requestAnimationFrame(() => firstFieldRef.current?.focus());
    return () => cancelAnimationFrame(t);
  }, [formOpen]);

  // 站点卡片视图的快捷补齐：站点没有行内表单的宿主行，直接打开新增弹窗，
  // 预填派生 id、站点 base_url 与目标类型，省去用户手填重复信息
  function quickAddType(group, type) {
    const base = stripTypeSuffix(group.members[0].id);
    closeForm();
    setForm({
      ...EMPTY_FORM,
      id: idForType(base, type),
      name: group.name,
      base_url: group.baseUrl,
    });
    setSelectedTypes([type]);
    setError('');
    setFormOpen(true);
  }

  async function submit(e) {
    e.preventDefault();
    setLoading(true);
    setError('');
    try {
      const payload = { ...form };
      // 粘贴来的 key 常带首尾空白/换行，上游会当无效凭据回 401，而面板显示
      // 「已保存」。提交前统一 trim；纯空白等同一个空串（不修改）。
      if (typeof payload.api_key === 'string') payload.api_key = payload.api_key.trim();
      const rawLimit = String(form.max_concurrency ?? '').trim();
      if (rawLimit) payload.max_concurrency = Number(rawLimit);
      else if (editingId) payload.max_concurrency = null;
      else delete payload.max_concurrency;
      // 成本估算：空串=未配置（不落字段），数字才提交。后端校验非负。
      const rawCost = String(form.cost_usd ?? '').trim();
      if (rawCost === '') { if (editingId) payload.cost_usd = ''; else delete payload.cost_usd; }
      else payload.cost_usd = Number(rawCost);
      // 秘钥脱敏三态：'inherit' 表示跟随网关默认，提交 null 让后端清掉字段；
      // 'on'/'off' 落成真正的布尔值。不能把 'inherit' 这串字符串发上去，
      // 后端校验只收布尔值或 null。
      if (payload.redact_secrets === 'on') payload.redact_secrets = true;
      else if (payload.redact_secrets === 'off') payload.redact_secrets = false;
      else payload.redact_secrets = null;
      if (editingId) {
        const savedId = editingId;
        const saved = await api.updateProvider(editingId, payload);
        closeForm();
        await reload();
        // 换 key 之后旧熔断是否跟着解除，只有后端知道（它比对的是磁盘上的旧值）。
        // 以前一律报「已保存」，运维看到成功提示却继续 503，只能自己去健康页猜。
        // 判断用后端回传的 auth_blocked：本来就没熔断的渠道换 key 不算「解除」，
        // 也不该吓唬用户说「仍生效」。
        if (saved?.auth_cleared) {
          toast.ok(`已保存 ${savedId}，已解除鉴权熔断`);
        } else if (saved?.auth_blocked) {
          const left = formatRemaining(saved?.remaining_ms);
          toast.warn(left
            ? `已保存 ${savedId}，但鉴权熔断仍生效（剩余 ${left}）`
            : `已保存 ${savedId}，鉴权熔断仍在生效`);
        } else {
          toast.ok(`已保存 ${savedId}`);
        }
        return;
      }
      // 多选类型批量创建：按勾选顺序串行建，中途失败的类型留在勾选集里供重试，
      // 已建好的不回滚（它们是合法配置，删除反而可能破坏刚挂上的路由）。
      const plan = plannedCreates(form.id, selectedTypes);
      const created = [];
      const failed = [];
      for (const item of plan) {
        try {
          await api.createProvider({ ...payload, id: item.id, type: item.type });
          created.push(item);
        } catch (err) {
          failed.push({ ...item, message: err.message });
        }
      }
      if (failed.length === 0) {
        const done = `已创建：${created.map((c) => c.id).join('、')}`;
        closeForm();
        await reload();
        toast.ok(done); // 成功提示走全局 toast，自动消失
      } else {
        setSelectedTypes(failed.map((f) => f.type));
        const okText = created.length ? `已建 ${created.map((c) => c.id).join('、')}；` : '';
        const summary = `${okText}未建成：${failed.map((f) => `${f.id}(${f.message})`).join('；')}`;
        await reload();
        setError(summary);
      }
    } catch (e) {
      setError(e.message);
    } finally {
      setLoading(false);
    }
  }

  async function remove(ids) {
    if (deleting || !ids.length) return;
    const count = ids.length;
    if (!(await confirmAction({
      title: count === 1 ? '删除 provider' : `批量删除 ${count} 个 provider`,
      message: (
        <>
          确认删除以下 {count} 个 provider？此操作无法撤销。
          <ul className="provider-delete-list">
            {ids.map((id) => <li key={id}><code>{id}</code></li>)}
          </ul>
          将同步移除相关路由候选。失去全部候选的模型路由也会被删除。
        </>
      ),
      danger: true,
      confirmText: '删除',
    }))) return;

    setDeleting(true);
    try {
      // 每次 DELETE 都会写同一份配置，串行执行，整批只刷新一次。
      const failed = [];
      for (const id of ids) {
        try {
          await api.deleteProvider(id);
        } catch (e) {
          failed.push({ id, message: e.message });
        }
      }
      await reload();
      if (failed.length) {
        const first = failed[0];
        toast.err(`已删除 ${count - failed.length} 个，失败 ${failed.length} 个：${first.id}（${first.message}）${failed.length > 1 ? '等' : ''}`);
      } else {
        toast.ok(`已删除 ${count === 1 ? ids[0] : `${count} 个 provider`}，相关路由候选已同步移除`);
      }
    } finally {
      setDeleting(false);
    }
  }

  async function toggleEnabled(p) {
    try {
      await api.updateProvider(p.id, { enabled: !p.enabled });
      await reload();
    } catch (e) {
      toast.err(e.message);
    }
  }

  function startDuplicate(p) {
    setEditingId(null);
    setAddTypeFor(null);
    setDuplicatingId(p.id);
    setDupForm({ id: `${p.id}-copy`, type: p.type, api_key: '', group: '' });
  }

  function cancelDuplicate() {
    setDuplicatingId(null);
    setDupForm({ id: '', type: '', api_key: '', group: '' });
  }

  // ---- 行内「添加类型」：给当前站点补齐缺失的协议类型 ----
  // 用 duplicate 端点克隆 base_url/api_key（服务端完成，真实 key 不过浏览器），
  // 与「复制」的区别在于：这里 id 按站点基 id + 类型后缀自动派生、类型只能选缺失项。
  function startAddType(p) {
    setEditingId(null);
    setDuplicatingId(null);
    const missing = missingById[p.id] || [];
    if (missing.length === 0) return;
    const base = stripTypeSuffix(p.id);
    const autoId = idForType(base, missing[0]);
    setAddTypeFor(p.id);
    setAddTypeForm({ id: autoId, type: missing[0], base, autoId });
  }

  function cancelAddType() {
    setAddTypeFor(null);
    setAddTypeForm({ id: '', type: '', base: '', autoId: '' });
  }

  function changeAddTypeType(nextType) {
    setAddTypeForm((f) => {
      if (f.id === f.autoId) {
        const id = idForType(f.base, nextType);
        return { ...f, type: nextType, id, autoId: id };
      }
      return { ...f, type: nextType };
    });
  }

  async function submitAddType(e) {
    e.preventDefault();
    try {
      await api.duplicateProvider(addTypeFor, { id: addTypeForm.id.trim(), type: addTypeForm.type });
      const done = `已添加：${addTypeForm.id.trim()}`;
      cancelAddType();
      await reload();
      toast.ok(done);
    } catch (e) {
      toast.err(e.message);
    }
  }

  function handleProviderAction(action, provider, event) {
    event?.currentTarget?.closest('details')?.removeAttribute('open');
    if (action === 'toggle') toggleEnabled(provider);
    if (action === 'duplicate') startDuplicate(provider);
    if (action === 'add-type') startAddType(provider);
    if (action === 'balance') fetchBalance(provider.id);
    if (action === 'copy-key') copyProviderKey(provider.id);
    if (action === 'unblock') unblockProvider(provider);
    if (action === 'delete') remove([provider.id]);
  }

  // 换 key 后立刻恢复调度：只解熔断不动历史统计。失败直接抛给 toast，
  // 用户能立刻看出是「key 还没生效」还是「接口出错」。
  async function unblockProvider(provider) {
    try {
      await api.unblockProvider(provider.id);
      toast.ok(`已解除 ${provider.id} 的鉴权熔断，下次请求将重新尝试该渠道`);
      await reload();
    } catch (e) {
      toast.err(e.message);
    }
  }

  async function submitDuplicate(e) {
    e.preventDefault();
    try {
      // base_url / api_key 由后端直接从原 provider 复制，全程不经过浏览器；
      // 前端只需要传新 id、（可选）新 type 和（可选）覆盖用的新 api_key。
      await api.duplicateProvider(duplicatingId, {
        id: dupForm.id.trim(),
        type: dupForm.type,
        ...(dupForm.api_key ? { api_key: dupForm.api_key } : {}),
        ...(dupForm.group.trim() ? { group: dupForm.group.trim() } : {}),
      });
      cancelDuplicate();
      await reload();
    } catch (e) {
      toast.err(e.message);
    }
  }

  const filterText = providerFilter.trim().toLowerCase();
  const filteredProviders = providers.filter((p) => {
    const matchesText = !filterText || [p.id, p.name, p.base_url, p.type, p.api_key, p.api_key_fingerprint]
      .some((value) => String(value || '').toLowerCase().includes(filterText));
    // 「已熔断」是运维最常找的一类：key 失效后整条渠道停摆，按启用/禁用
    // 筛根本挑不出来（它两边都不属于）。三者允许重叠：熔断的渠道配置上仍是
    // 「启用」，把它从「仅启用」里摘掉反而会让人以为配置被改了。
    const matchesStatus = providerStatus === 'all'
      || (providerStatus === 'blocked' ? !!p.auth_blocked
        : providerStatus === 'enabled' ? !!p.enabled : !p.enabled);
    return matchesText && matchesStatus;
  });

  // 删除目标始终与当前筛选结果取交集；视图切换和折叠不改变筛选范围。
  const selected = filteredProviders.filter((p) => selectedIds.has(p.id)).map((p) => p.id);
  const selectionDisabled = deleting || listLoading || !!listError;

  function selectionBox(items, label) {
    const count = items.filter((p) => selectedIds.has(p.id)).length;
    return (
      <input
        type="checkbox"
        className="provider-check"
        aria-label={label}
        title={label}
        disabled={selectionDisabled || !items.length}
        checked={count > 0 && count === items.length}
        ref={(el) => { if (el) el.indeterminate = count > 0 && count < items.length; }}
        onChange={(e) => {
          const checked = e.target.checked;
          setSelectedIds((prev) => {
            const next = new Set(prev);
            for (const { id } of items) {
              if (checked) next.add(id);
              else next.delete(id);
            }
            return next;
          });
        }}
      />
    );
  }

  // 缺失协议基于全量配置计算，过滤只影响展示，避免搜索结果改变实际操作语义。
  const allSiteGroups = groupProviders(providers);
  const missingById = {};
  for (const g of allSiteGroups) {
    for (const c of g.credentials) {
      const missing = missingTypes(c);
      for (const m of c.members) missingById[m.id] = missing;
    }
  }
  const siteGroups = groupProviders(filteredProviders);
  const siteById = {};
  const credentialById = {};
  for (const g of siteGroups) {
    for (const c of g.credentials) {
      for (const m of c.members) {
        siteById[m.id] = g;
        credentialById[m.id] = c;
      }
    }
  }
  // 站点视图要用的缺失协议：条目级（给 TypeEntry 的添加类型按钮）与
  // 站点级（整站都没覆盖的类型，给站点卡片的快捷补齐）
  const cardGroups = siteGroups.map((g) => {
    const siteHave = new Set(g.members.map((m) => m.type));
    const byId = {};
    for (const c of g.credentials) {
      const missing = missingTypes(c);
      for (const m of c.members) byId[m.id] = missing;
    }
    return {
      ...g,
      __missingSite: PROVIDER_TYPES.filter((t) => !siteHave.has(t)),
      credentials: g.credentials.map((c) => ({
        ...c,
        members: c.members.map((m) => ({ ...m, __missing: byId[m.id] || [] })),
      })),
    };
  });

  // 新增模式的创建计划与 id 冲突检测（实时预览、冲突即禁提交）
  const planned = editingId ? [] : plannedCreates(form.id, selectedTypes);
  const existingIds = new Set(providers.map((p) => p.id));
  const conflicts = planned.filter((c) => existingIds.has(c.id));
  // base_url 实时校验（与后端 PUT 同规则），非法时禁提交并标红
  const urlInvalid = form.base_url.trim() !== '' && !isHttpUrl(form.base_url.trim());
  const limitText = String(form.max_concurrency ?? '').trim();
  const concurrencyInvalid = limitText !== '' && (!Number.isInteger(Number(limitText)) || Number(limitText) <= 0);
  const costText = String(form.cost_usd ?? '').trim();
  const costInvalid = costText !== '' && (!Number.isFinite(Number(costText)) || Number(costText) < 0);
  const canSubmit = editingId ? !loading && !urlInvalid && !concurrencyInvalid && !costInvalid
    : !loading && form.id.trim() !== '' && planned.length > 0 && conflicts.length === 0 && !urlInvalid && !concurrencyInvalid && !costInvalid;

  const displayProviders = view === 'none' ? filteredProviders
    : view === 'type'
      ? [...filteredProviders].sort((a, b) => a.type.localeCompare(b.type) || a.id.localeCompare(b.id))
      : siteGroups.flatMap((g) => g.credentials.flatMap((c) => c.members));

  const siteSections = buildSiteSections(cardGroups);
  const isSectionOpen = (s) => sectionOverrides[s.key] ?? s.defaultOpen;

  // 批量迁移：导出下载 + 导入弹窗。导入默认只看校验结果（preview），
  // 用户确认后才真正落盘；导出带明文 key 前要二次确认
  const [importDraft, setImportDraft] = useState(null);
  const [exporting, setExporting] = useState(false);

  async function doExport(includeSecrets) {
    setExporting(true);
    try {
      const data = await api.transferExport(null, includeSecrets);
      const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
      const name = includeSecrets
        ? `llgw-transfer-secret-${stamp}.json`
        : `llgw-transfer-redacted-${stamp}.json`;
      const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = name;
      a.click();
      URL.revokeObjectURL(url);
      toast.ok(includeSecrets
        ? `已导出 ${data.providers.length} 个 provider（含明文 key，请妥善保管）`
        : `已导出 ${data.providers.length} 个 provider 的脱敏结构`);
    } catch (e) {
      toast.err(e.message);
    } finally {
      setExporting(false);
    }
  }

  async function onExportClick() {
    const withSecrets = await confirmAction({
      title: '批量导出',
      message: '导出内容用于迁移到另一台机器。脱敏版不含 API Key（可安全分享结构），含密钥版可完整恢复，请妥善保管。',
      confirmText: '导出含密钥版',
      cancelText: '导出脱敏版',
    });
    doExport(withSecrets);
  }

  function onImportFile(e) {
    const file = e.target.files?.[0];
    e.target.value = ''; // 允许重复选同一个文件
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      try {
        const payload = JSON.parse(String(reader.result));
        // 先 preview 一次：只校验不落盘，把结果给用户确认
        api.transferImport(payload, { preview: true })
          .then((result) => setImportDraft({ payload, result, overwrite: false }))
          .catch((err) => toast.err(err.message));
      } catch (err) {
        toast.err(`文件不是合法 JSON：${err.message}`);
      }
    };
    reader.onerror = () => toast.err('读取文件失败');
    reader.readAsText(file);
  }

  async function confirmImport() {
    if (!importDraft) return;
    try {
      const result = await api.transferImport(importDraft.payload, { overwrite: importDraft.overwrite });
      setImportDraft(null);
      toast.ok(`导入完成：${result.imported.providers} 个 provider、${result.imported.models} 个模型路由；跳过已存在 ${result.skipped.length} 个`);
      await reload();
    } catch (e) {
      toast.err(e.message);
    }
  }

  return (
    <div className="providers-page">
      <div className="row between providers-heading">
        <div>
          <h2>Providers</h2>
          <span className="provider-result-count">显示 {filteredProviders.length} / {providers.length}</span>
        </div>
        <div className="row providers-toolbar">
          <input
            aria-label="搜索 provider"
            className="provider-search"
            placeholder="搜索 ID / 名称 / 域名 / Key 指纹"
            value={providerFilter}
            disabled={deleting}
            onChange={(e) => { setProviderFilter(e.target.value); setSelectedIds(new Set()); }}
          />
          <select
            title="筛选 provider 状态"
            value={providerStatus}
            disabled={deleting}
            onChange={(e) => { setProviderStatus(e.target.value); setSelectedIds(new Set()); }}
          >
            <option value="all">全部状态</option>
            <option value="enabled">仅启用</option>
            <option value="disabled">仅禁用</option>
            <option value="blocked">仅已熔断</option>
          </select>
          <select value={view} onChange={(e) => changeView(e.target.value)} title="列表展示方式">
            <option value="site">按站点（卡片）</option>
            <option value="none">平铺表格</option>
            <option value="type">按类型分组</option>
          </select>
          <button className="btn" onClick={openAdd}>+ 新增 provider</button>
          <button className="btn secondary" onClick={onExportClick} disabled={exporting || providers.length === 0} title="导出全部 provider 与路由，用于迁移到另一台机器">
            {exporting ? '导出中…' : '导出'}
          </button>
          <button
            className="btn secondary"
            type="button"
            title="从导出文件导入 provider 与路由"
            onClick={() => document.getElementById('import-file-input')?.click()}
          >
            导入
          </button>
          <input
            id="import-file-input"
            type="file"
            accept=".json,application/json"
            style={{ display: 'none' }}
            onChange={onImportFile}
          />
        </div>
      </div>
      <p className="providers-hint">
        同一个中转站支持多种协议：新增时勾选多个类型一次建齐；事后补协议用行内「添加类型」，换账号才用「复制」。
      </p>
      <div className="row provider-bulk-toolbar" role="group" aria-label="批量操作">
        <label className="row">
          {selectionBox(filteredProviders, '全选当前筛选结果')}
          全选当前筛选结果（{filteredProviders.length}）
        </label>
        <span aria-live="polite">已选 {selected.length} 个</span>
        {selected.length > 0 && (
          <button type="button" className="btn secondary" disabled={deleting} onClick={() => setSelectedIds(new Set())}>
            清空选择
          </button>
        )}
        <button
          type="button"
          className="btn danger"
          disabled={selectionDisabled || !selected.length}
          onClick={() => remove(selected)}
        >
          {deleting ? '删除中…' : '批量删除'}
        </button>
      </div>

      {view === 'site' && listLoading && (
        <div className="card site-cards site-cards-loading">
          {[0, 1, 2].map((i) => (
            <div key={i} className="site-card site-card-skeleton">
              <div className="skeleton-row" style={{ width: '42%' }} />
              <div className="skeleton-row" style={{ width: '68%' }} />
              <div className="skeleton-row" style={{ width: '30%' }} />
            </div>
          ))}
        </div>
      )}
      {view === 'site' && !listLoading && listError && (
        <div className="card list-state list-state-error">
          <span>{listError}</span>
          <button className="btn secondary" type="button" onClick={reload}>重试</button>
        </div>
      )}
      {view === 'site' && !listLoading && !listError && (
        <div className="site-sections">
          {siteSections.map((s) => (
            <section className="site-section" key={s.key}>
              <button
                type="button"
                className="site-section-head"
                aria-expanded={isSectionOpen(s)}
                onClick={() => setSectionOverrides((prev) => ({ ...prev, [s.key]: !isSectionOpen(s) }))}
              >
                <span className="site-section-chevron" aria-hidden="true">{isSectionOpen(s) ? '▾' : '▸'}</span>
                <span className="site-section-label">{s.label}</span>
                <span className="site-section-note">{s.note}</span>
              </button>
              {isSectionOpen(s) && (
                <SiteCards
                  groups={s.groups}
                  selectionBox={selectionBox}
                  healthById={healthById}
                  onEdit={startEdit}
                  onAction={handleProviderAction}
                  onQuickAddType={quickAddType}
                />
              )}
            </section>
          ))}
        </div>
      )}
      {view !== 'site' && (
      <div className="card providers-card">
        <table className="provider-table">
          <thead>
            <tr><th>ID</th><th>名称</th><th>分组</th><th>类型</th><th>Base URL</th><th>成本</th><th>并发</th><th>状态</th><th></th></tr>
          </thead>
          <tbody>
            {listLoading && [82, 64, 74, 58].map((w, i) => (
              <tr key={i}><td colSpan={9} className="list-state"><div className="skeleton-row" style={{ width: `${w}%` }} /></td></tr>
            ))}
            {!listLoading && listError && (
              <tr>
                <td colSpan={9} className="list-state list-state-error">
                  <span>{listError}</span>
                  <button className="btn secondary" type="button" onClick={reload}>重试</button>
                </td>
              </tr>
            )}
            {!listLoading && !listError && displayProviders.map((p, index) => (
              <Fragment key={p.id}>
                {view === 'type' && (index === 0 || displayProviders[index - 1].type !== p.type) && (
                  <tr className={`provider-group-row provider-group-row--${p.type}`}><th colSpan={9}>{p.type}</th></tr>
                )}
                {view === 'site' && (index === 0 || siteById[displayProviders[index - 1].id].key !== siteById[p.id].key) && (
                  <tr className="provider-group-row provider-group-row--site">
                    <th colSpan={9}>
                      <span>{siteById[p.id].name}</span>
                      <span className="provider-group-meta">
                        {siteById[p.id].baseUrl} · {siteById[p.id].credentials.length} 个凭据 · {siteById[p.id].members.length} 个条目
                      </span>
                    </th>
                  </tr>
                )}
                {view === 'site' && (index === 0
                  || siteById[displayProviders[index - 1].id].key !== siteById[p.id].key
                  || credentialById[displayProviders[index - 1].id].key !== credentialById[p.id].key) && (
                  <tr className="provider-credential-row">
                    <th colSpan={9}>
                      <span>凭据</span>
                      <span className="provider-group-meta">{credentialById[p.id].label} · {credentialById[p.id].members.length} 个条目</span>
                    </th>
                  </tr>
                )}
                <tr className={[p.enabled ? null : 'provider-row-disabled',
                  p.auth_blocked ? 'provider-row-blocked' : null].filter(Boolean).join(' ') || undefined}>
                  <td>
                    <span className="row provider-cell-nowrap">
                      {selectionBox([p], `选择 provider ${p.id}`)}
                      {p.id}
                      <CopyButton text={p.id} title="复制 ID" />
                    </span>
                  </td>
                  <td><span className="row provider-name-cell">{p.name}</span></td>
                  <td>{p.group ? <span className="credential-group">{p.group}</span> : <span className="provider-meta-empty">默认</span>}</td>
                  <td><span className={`type-chip type-chip--${p.type}`}>{p.type}</span></td>
                  <td className="provider-url-cell">
                    <span className="row provider-cell-nowrap">
                      <span className="provider-url-text">{p.base_url}</span>
                      <CopyButton text={p.base_url} title="复制 Base URL" />
                    </span>
                  </td>
                  <td className="provider-meta-num">{p.cost_usd != null ? formatCost(p.cost_usd) : <span className="provider-meta-empty">-</span>}</td>
                  <td className="provider-meta-num">{p.max_concurrency != null ? p.max_concurrency : <span className="provider-meta-empty">不限</span>}</td>
                  <td>
                    <span className="row">
                      <span className={`badge ${p.enabled ? 'ok' : 'muted'}`}>{p.enabled ? '启用' : '禁用'}</span>
                      {p.auth_blocked && (
                        <span
                          className="badge err"
                          title={`连续 ${p.auth_failures} 次鉴权失败，该渠道下所有模型已停止调度。点本行 ⋯ 菜单里的「解除鉴权熔断」可立即恢复调度，不必等冷却到期；换 key 保存后也会自动解除。`}
                        >
                          鉴权熔断{formatRemaining(p.remaining_ms) ? ` · ${formatRemaining(p.remaining_ms)}` : ''}
                        </span>
                      )}
                    </span>
                  </td>
                  <td>
                    <div className="provider-actions">
                      <button className="btn secondary" onClick={() => startEdit(p)}>编辑</button>
                      <PopoverMenu summaryAriaLabel={`打开 ${p.id} 的更多操作`}>
                          <button type="button" onClick={(e) => handleProviderAction('toggle', p, e)}>{p.enabled ? '禁用' : '启用'}</button>
                          <button type="button" onClick={(e) => handleProviderAction('duplicate', p, e)}>复制</button>
                          <button
                            type="button"
                            disabled={(missingById[p.id] || []).length === 0}
                            title={(missingById[p.id] || []).length === 0 ? '该站点已覆盖全部三种类型' : `补齐：${missingById[p.id].join(' / ')}`}
                            onClick={(e) => handleProviderAction('add-type', p, e)}
                          >
                            添加类型
                          </button>
                          <button type="button" onClick={(e) => handleProviderAction('copy-key', p, e)}>复制 API Key</button>
                      {p.auth_blocked && (
                        <button type="button" onClick={(e) => handleProviderAction('unblock', p, e)}>解除鉴权熔断</button>
                      )}
                          <button type="button" disabled={balance[p.id]?.loading} onClick={(e) => handleProviderAction('balance', p, e)}>{balance[p.id]?.loading ? '查询中…' : '查询余额'}</button>
                          <button type="button" className="danger-text" onClick={(e) => handleProviderAction('delete', p, e)}>删除</button>
                        </PopoverMenu>
                    </div>
                  </td>
                </tr>
                {balance[p.id] && (
                  <tr>
                      <td colSpan={9} className="provider-inline-row">
                        <BalanceDetail state={balance[p.id]} />
                      </td>
                  </tr>
                )}
                {duplicatingId === p.id && (
                  <tr>
                      <td colSpan={9} className="provider-inline-row">
                        <form className="row provider-inline-form" onSubmit={submitDuplicate}>
                          <span className="provider-inline-label">复制自 {p.id} →</span>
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
                          placeholder="分组，如 Claude 专线"
                          value={dupForm.group}
                          onChange={(e) => setDupForm({ ...dupForm, group: e.target.value })}
                        />
                        <input
                          type="password"
                          placeholder="新 API Key，留空沿用原 key"
                          value={dupForm.api_key}
                          onChange={(e) => setDupForm({ ...dupForm, api_key: e.target.value })}
                          className="provider-key-input"
                        />
                        <button className="btn" type="submit">确认复制</button>
                        <button className="btn secondary" type="button" onClick={cancelDuplicate}>取消</button>
                      </form>
                    </td>
                  </tr>
                )}
                {addTypeFor === p.id && (
                  <tr>
                      <td colSpan={9} className="provider-inline-row">
                        <form className="row provider-inline-form" onSubmit={submitAddType}>
                          <span className="provider-inline-label">为 {p.id} 添加类型 →</span>
                        <input
                          placeholder="新条目的 ID"
                          value={addTypeForm.id}
                          onChange={(e) => setAddTypeForm({ ...addTypeForm, id: e.target.value })}
                          required
                        />
                        <select value={addTypeForm.type} onChange={(e) => changeAddTypeType(e.target.value)}>
                          {(missingById[p.id] || []).map((t) => <option key={t} value={t}>{t}</option>)}
                        </select>
                        <button className="btn" type="submit">创建</button>
                        <button className="btn secondary" type="button" onClick={cancelAddType}>取消</button>
                      </form>
                    </td>
                  </tr>
                )}
              </Fragment>
            ))}
            {!listLoading && !listError && providers.length === 0 && (
              <tr><td colSpan={9} className="list-state">暂无 provider，点右上角「+ 新增 provider」</td></tr>
            )}
            {!listLoading && !listError && providers.length > 0 && displayProviders.length === 0 && (
              <tr><td colSpan={9} className="list-state">没有匹配的 provider，请调整搜索或状态筛选。</td></tr>
            )}
          </tbody>
        </table>
      </div>
      )}

      {formOpen && (
        <div className="modal-backdrop" onClick={cancelEdit}>
          <div className="modal-card" ref={modalCardRef} onClick={(e) => e.stopPropagation()}>
            <h3 className="modal-title">{editingId ? `编辑 provider: ${editingId}` : '新增 provider'}</h3>
            {error && <div className="alert err">{error}</div>}
        <form onSubmit={submit}>
          {!editingId && <div className="form-grid">
            <label>ID</label>
            <input
              ref={firstFieldRef}
              value={form.id}
              onChange={(e) => setForm({ ...form, id: e.target.value })}
              placeholder="merge / xiaoshuiguan / zai-official"
              required
            />
          </div>}
          <div className="form-grid">
            <label>名称</label>
            <input
              ref={editingId ? firstFieldRef : undefined}
              value={form.name}
              onChange={(e) => setForm({ ...form, name: e.target.value })}
              placeholder="展示用名称"
            />
          </div>
          {editingId && (
            <div className="form-grid">
              <label>类型</label>
              <span className="row provider-name-cell">
                <span className={`type-chip type-chip--${form.type}`}>{form.type}</span>
                <button
                  type="button"
                  className="btn secondary provider-type-switch"
                  title="后端模型是「一个条目 = 一个类型」，换协议请用「添加类型」新建条目，原条目保留"
                  onClick={async () => {
                    // 明确意图的跳转：先走脏检查，用户选择继续编辑就停在这里。
                    const cur = editingId;
                    if (!(await cancelEdit())) return;
                    startAddType(providers.find((p) => p.id === cur));
                  }}
                >
                  换协议？用「添加类型」
                </button>
              </span>
            </div>
          )}
          {!editingId && (
            <div className="form-grid">
              <label>类型</label>
              <div className="row provider-type-options">
                {PROVIDER_TYPES.map((t) => (
                  <label key={t} className="row provider-type-option">
                    <input
                      type="checkbox"
                      checked={selectedTypes.includes(t)}
                      onChange={(e) => setSelectedTypes((prev) =>
                        e.target.checked ? [...prev, t] : prev.filter((x) => x !== t)
                      )}
                    />
                    {t}
                  </label>
                ))}
              </div>
            </div>
          )}
          {!editingId && form.id.trim() && (
            <div className="form-grid">
              <label></label>
              {conflicts.length > 0 ? (
                <span className="form-hint form-hint-error">
                  id 冲突：{conflicts.map((c) => c.id).join('、')} 已存在，换个 ID 或减少勾选
                </span>
              ) : planned.length > 0 ? (
                <span className="form-hint form-hint-muted">
                  将创建 {planned.length} 个条目：
                  <span className="planned-chips">
                    {planned.map((c) => (
                      <span key={c.id} className="planned-chip">
                        <span className={`type-chip type-chip--${c.type}`}>{c.type}</span>
                        <code>{c.id}</code>
                      </span>
                    ))}
                  </span>
                </span>
              ) : (
                <span className="form-hint form-hint-error">至少勾选一个类型</span>
              )}
            </div>
          )}
          <div className="form-grid">
            <label>Base URL</label>
            <input
              value={form.base_url}
              onChange={(e) => setForm({ ...form, base_url: e.target.value })}
              placeholder="https://api-gateway.merge.dev/v1"
              required
            />
          </div>
          {urlInvalid && (
            <div className="form-grid">
              <label></label>
              <span className="form-hint form-hint-error">Base URL 需是无账号信息、query 和 fragment 的 http/https 地址</span>
            </div>
          )}
          {/* 编辑时也允许换 key：上游的 key 会过期、会被限额，换 key 是常规操作。
              留空 = 不修改（后端把空串当作「保持原值」），填了才替换。 */}
          <div className="form-grid">
            <label>API Key</label>
            <div className="form-field-stack">
              <input
                type="password"
                value={form.api_key}
                onChange={(e) => setForm({ ...form, api_key: e.target.value })}
                placeholder={editingId ? '留空表示不修改' : ''}
                autoComplete="new-password"
              />
              {editingId && (
                <span className="form-hint">
                  {editKeyHint?.source === 'environment'
                    ? `当前读自环境变量 ${editKeyHint.variable}。填新值会改为明文存在 providers.json，不再跟随环境变量。`
                    : `当前 ${editKeyHint?.mask || '未配置'}。留空保持原 key，填写即替换。`}
                </span>
              )}
            </div>
          </div>
          <div className="form-grid">
            <label>启用</label>
            <input type="checkbox" checked={form.enabled} onChange={(e) => setForm({ ...form, enabled: e.target.checked })} />
          </div>
          <div className="form-grid">
            <label>分组</label>
            <input
              value={form.group ?? ''}
              onChange={(e) => setForm({ ...form, group: e.target.value })}
              placeholder="站内套餐/分组，如 default、vip、Claude 专线"
            />
          </div>
          <div className="form-grid">
            <label>出站网络</label>
            <select
              value={form.network || 'inherit'}
              onChange={(e) => setForm({ ...form, network: e.target.value })}
            >
              <option value="inherit">跟随网关（默认）</option>
              <option value="direct">直连（绕过代理）</option>
              <option value="proxy">强制走代理</option>
            </select>
          </div>
          <div className="form-grid">
            <label></label>
            <span className="form-hint">
              {form.network === 'direct'
                ? `直连主机 ${hostnameOf(form.base_url) || '（先填 Base URL）'} 会写入 NO_PROXY，重启网关后生效。`
                : form.network === 'proxy'
                  ? '该主机会从直连白名单里剔除，强制经过网关代理。重启网关后生效。'
                  : '继承全局 network_mode；需要单独绕开代理时选「直连」。'}
            </span>
          </div>
          <div className="form-grid">
            <label>出站实现</label>
            <select
              value={form.egress || 'node'}
              onChange={(e) => setForm({ ...form, egress: e.target.value })}
            >
              <option value="node">Node 直发（默认）</option>
              <option value="python">Python 出口（sidecar 代发）</option>
            </select>
          </div>
          <div className="form-grid">
            <label></label>
            <span className="form-hint">
              {form.egress === 'python'
                ? '该上游由本机 Python 出口代发（需网关已拉起 8788）。适合 Node 直连被站点防护拦截、或经代理读流被掐断的上游。'
                : '用网关自身的 fetch 直接请求上游；出站代理由上面的「出站网络」和全局网络模式决定。'}
            </span>
          </div>
          <div className="form-grid">
            <label>秘钥脱敏</label>
            <select
              value={form.redact_secrets || 'inherit'}
              onChange={(e) => setForm({ ...form, redact_secrets: e.target.value })}
            >
              <option value="inherit">跟随网关默认</option>
              <option value="on">开启：出站前替换成 [REDACTED:…]</option>
              <option value="off">关闭：原文照发</option>
            </select>
          </div>
          <div className="form-grid">
            <label></label>
            <span className="form-hint">
              {form.redact_secrets === 'on'
                ? '发往该上游的请求里，API key / 私钥块 / 连接串密码会被换成 [REDACTED:类型]。模型能看到结构，但看不到原值。'
                : form.redact_secrets === 'off'
                  ? '明文凭据会原样发到该上游；只对完全可信的自建上游这么设。'
                  : '继承「设置 → 网关 → 出站秘钥脱敏」的总开关；默认关闭。'}
            </span>
          </div>
          <div className="form-grid">
            <label>并发上限</label>
            <input
              type="number"
              min="1"
              step="1"
              value={form.max_concurrency ?? ''}
              onChange={(e) => setForm({ ...form, max_concurrency: e.target.value })}
              placeholder="留空表示不限"
            />
          </div>
          {concurrencyInvalid && <div className="form-grid"><label></label><span className="form-hint form-hint-error">并发上限必须是正整数</span></div>}
          <div className="form-grid">
            <label>成本估算 (USD/请求)</label>
            <input
              type="number"
              min="0"
              step="0.0001"
              value={form.cost_usd ?? ''}
              onChange={(e) => setForm({ ...form, cost_usd: e.target.value })}
              placeholder="留空表示未配置，cost profile 按它排序"
            />
          </div>
          {costInvalid && <div className="form-grid"><label></label><span className="form-hint form-hint-error">成本必须是 0 或正数</span></div>}
          <div className="row">
            <button className="btn" type="submit" disabled={!canSubmit}>{editingId ? '保存修改' : '添加'}</button>
            <button className="btn secondary" type="button" onClick={cancelEdit}>取消</button>
          </div>
        </form>
          </div>
        </div>
      )}

      {importDraft && (
        <div className="modal-backdrop" onClick={() => setImportDraft(null)}>
          <div className="modal-card import-card" onClick={(e) => e.stopPropagation()}>
            <div className="create-model-head">
              <h3>确认导入</h3>
              <button type="button" className="icon-btn" aria-label="关闭" onClick={() => setImportDraft(null)}>✕</button>
            </div>
            <div className="import-summary">
              <div className="stat-tile">
                <div className="stat-tile-value">{importDraft.result.imported.providers}</div>
                <div className="stat-tile-label">将导入的 provider</div>
              </div>
              <div className="stat-tile">
                <div className="stat-tile-value">{importDraft.result.imported.models}</div>
                <div className="stat-tile-label">将导入的模型路由</div>
              </div>
              <div className="stat-tile">
                <div className="stat-tile-value">{importDraft.result.skipped.length}</div>
                <div className="stat-tile-label">跳过（已存在）</div>
              </div>
            </div>
            {importDraft.result.errors.length > 0 && (
              <div className="import-warnings">
                {importDraft.result.errors.map((err, i) => (
                  <div key={i} className="import-warning-row">⚠ {err}</div>
                ))}
              </div>
            )}
            <label className="import-overwrite">
              <input
                type="checkbox"
                checked={importDraft.overwrite}
                onChange={(e) => setImportDraft((prev) => prev && { ...prev, overwrite: e.target.checked })}
              />
              覆盖同名 provider（默认跳过已存在的站点）
            </label>
            <div className="row create-model-actions">
              <span className="observe-hint">导入后路由会追加到现有模型末尾</span>
              <button type="button" className="btn secondary" onClick={() => setImportDraft(null)}>取消</button>
              <button type="button" className="btn" onClick={confirmImport}>确认导入</button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

// 只用于把 Base URL 里的主机名展示给用户看：真正写进 NO_PROXY 的是后端
// 从同一份配置推导出来的主机，前端不做二次加工。
function hostnameOf(url) {
  try { return new URL(String(url)).hostname; } catch { return ''; }
}
