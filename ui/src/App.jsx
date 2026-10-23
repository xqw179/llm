import { useState, useEffect } from 'react';
import { api, getAdminKey, setAdminKey } from './api.js';
import ProvidersPage from './pages/ProvidersPage.jsx';
import RoutesPage from './pages/RoutesPage.jsx';
import ObservePage from './pages/ObservePage.jsx';
import TestConsolePage from './pages/TestConsolePage.jsx';
import FreeRadarPage from './pages/FreeRadarPage.jsx';
import FingerprintPage from './pages/FingerprintPage.jsx';
import AssistantPage from './pages/AssistantPage.jsx';
import Agent2ApiPage from './pages/Agent2ApiPage.jsx';
import OverviewPage from './pages/OverviewPage.jsx';
import SettingsPage from './pages/SettingsPage.jsx';
import CopyButton from './components/CopyButton.jsx';
import ToastHost from './toast.jsx';
import { toast } from './toast.jsx';
import ConfirmDialogHost, { confirmAction } from './confirm.jsx';
import NotificationStrip from './components/NotificationStrip.jsx';

const PAGES = [
  { id: 'overview', label: '首页总览' },
  { id: 'providers', label: 'Providers' },
  { id: 'routes', label: 'Models / Routing' },
  { id: 'observe', label: '观测' },
  { id: 'settings', label: '设置' },
  { id: 'test', label: '测试控制台' },
  // 扩展功能：上游免费模型实时探活。低频工具，沉到侧栏底部
  { id: 'radar', label: '免费雷达 ⚡', ext: true },
  // 扩展功能：模型指纹核对。同样低频、按次计费，一并沉到底部
  { id: 'fingerprint', label: '指纹检测', ext: true },
  // 扩展功能：只读分析网关状态。同样低频
  { id: 'assistant', label: '网关助手', ext: true },
  // 扩展功能：本地 Agent2API 网关的账号/模型/用量镜像（只读）
  { id: 'agent2api', label: 'Agent2API', ext: true },
];

const MAIN_PAGES = PAGES.filter((p) => !p.ext);
const EXT_PAGES = PAGES.filter((p) => p.ext);

function pageFromHash() {
  const h = window.location.hash.replace(/^#\/?/, '');
  return PAGES.some((p) => p.id === h) ? h : 'overview';
}

export default function App() {
  const [page, setPage] = useState(pageFromHash);
  const [navOpen, setNavOpen] = useState(false);
  const [pingOk, setPingOk] = useState(null);
  const [keyInput, setKeyInput] = useState(getAdminKey());
  const [savedKey, setSavedKey] = useState(() => getAdminKey());
  const [keyRevealed, setKeyRevealed] = useState(false);
  const [security, setSecurity] = useState(null);
  // 全局故障横幅的数据源：App 层只拉轻量日志（30 条/30 秒），与观测页的
  // 3 秒重轮询解耦——横幅只需要「有没有 provider 连败」这一个信号。
  const [bannerLogs, setBannerLogs] = useState([]);
  const [bannerDismissed, setBannerDismissed] = useState([]);

  useEffect(() => {
    api.ping().then(() => setPingOk(true)).catch(() => setPingOk(false));
  }, []);

  // 侧栏 Key 的状态机：empty（没有可用凭据）/ saved（与已存值一致）/
  // dirty（改过没存）/ clearing（把已有 Key 清成空，需要二次确认）
  const trimmedKey = keyInput.trim();
  const keyState = (() => {
    if (!savedKey) {
      return {
        tone: 'err',
        label: '未配置',
        saveLabel: '保存',
        hint: '管理接口返回 401。仅存本浏览器，换 origin 读不到。',
      };
    }
    if (!trimmedKey) {
      return { tone: 'warn', label: '待清除', saveLabel: '清除', hint: '保存会删掉本地凭据，之后要重新粘贴。' };
    }
    if (trimmedKey !== savedKey) {
      return { tone: 'warn', label: '未保存', saveLabel: '保存', hint: '点了保存才生效。' };
    }
    return { tone: 'ok', label: '已保存', saveLabel: '保存', hint: '仅存本浏览器 localStorage，刷新仍在。' };
  })();

  async function saveAdminKey() {
    if (!trimmedKey) {
      const sure = await confirmAction({
        title: '清除管理面板 Key',
        message: '输入框是空的，保存会删掉本浏览器保存的 Key，之后所有管理接口都会返回 401。确认要清除吗？',
        confirmText: '仍然清除',
        cancelText: '取消',
      });
      if (!sure) return;
      setAdminKey('');
      setSavedKey('');
      toast.ok('已清除本地凭据');
      return;
    }
    setAdminKey(trimmedKey);
    setSavedKey(trimmedKey);
    toast.ok('管理面板 Key 已保存，请刷新页面');
  }

  // 横幅轮询：页面隐藏时浏览器定时器自然节流，无需额外可见性处理
  useEffect(() => {
    let stop = false;
    const tick = async () => {
      try {
        const l = await api.logs(30);
        if (!stop) setBannerLogs(l);
      } catch { /* 离线时横幅自然不显示 */ }
    };
    tick();
    const timer = setInterval(tick, 30000);
    return () => { stop = true; clearInterval(timer); };
  }, []);

  // 管理凭据的迁移/默认值风险由服务端计算，前端不接触原始配置值。
  useEffect(() => {
    api.gatewayConfig()
      .then((c) => setSecurity(c))
      .catch((err) => {
        if (err?.body?.error?.type === 'admin_auth_not_configured') {
          setSecurity({ admin_api_key_required_for_remote: true });
        }
      });
  }, []);

  useEffect(() => {
    const onHash = () => setPage(pageFromHash());
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);

  return (
    <>
      <ToastHost />
      <ConfirmDialogHost />
      <div className="app">
        <aside className={`sidebar${navOpen ? ' open' : ''}`}>
        <h1>Local LLM Gateway</h1>
        <nav>
          {MAIN_PAGES.map((p) => (
            <button
              key={p.id}
              className={page === p.id ? 'active' : ''}
              aria-current={page === p.id ? 'page' : undefined}
              onClick={() => { window.location.hash = p.id; setNavOpen(false); }}
            >
              {p.label}
            </button>
          ))}
        </nav>
        <div style={{ padding: '16px', borderTop: '1px solid var(--border)', marginTop: 12 }}>
          <nav>
            {EXT_PAGES.map((p) => (
              <button
                key={p.id}
                className={`radar-nav ${page === p.id ? 'active' : ''}`}
                aria-current={page === p.id ? 'page' : undefined}
                onClick={() => { window.location.hash = p.id; setNavOpen(false); }}
              >
                {p.label}
              </button>
            ))}
          </nav>
          <div style={{ fontSize: 12, color: 'var(--muted)', marginBottom: 6 }}>
            网关状态：{pingOk == null ? '检测中…' : pingOk ? <span className="badge ok">在线</span> : <span className="badge err">离线</span>}
          </div>
          <div className="row between" style={{ marginBottom: 4 }}>
            <label htmlFor="admin-api-key" style={{ fontSize: 12, color: 'var(--muted)' }}>
              管理面板 Key
            </label>
            {/* Key 只存在浏览器 localStorage，换 origin（localhost ↔ 127.0.0.1）就
                读不到了。把状态显式标出来，否则「key 怎么没了」只能靠猜。 */}
            <span
              className={`badge ${keyState.tone}`}
              title={keyState.hint}
            >
              {keyState.label}
            </span>
          </div>
          <div className="row" style={{ marginBottom: 4, flexWrap: 'wrap', gap: 4 }}>
            <input
              id="admin-api-key"
              style={{ flex: '1 1 100%', minWidth: 0 }}
              type={keyRevealed ? 'text' : 'password'}
              placeholder="admin_api_key"
              value={keyInput}
              onChange={(e) => setKeyInput(e.target.value)}
              title="只保存在本浏览器 localStorage；换 origin（localhost ↔ 127.0.0.1）会读不到"
            />
            <button
              type="button"
              className="btn secondary"
              style={{ flex: '0 0 auto' }}
              title={keyRevealed ? '隐藏' : '显示明文'}
              onClick={() => setKeyRevealed((v) => !v)}
            >
              {keyRevealed ? '隐藏' : '显示'}
            </button>
            <CopyButton text={keyInput} title="复制管理面板 Key" />
            <button
              type="button"
              className="btn secondary"
              style={{ flex: '1 1 auto' }}
              onClick={saveAdminKey}
            >
              {keyState.saveLabel}
            </button>
          </div>
          <div className="admin-key-hint">{keyState.hint}</div>
        </div>
      </aside>
      {navOpen && <div className="nav-backdrop" onClick={() => setNavOpen(false)} />}
      <main className="main">
        <button
          className="nav-toggle"
          aria-label="切换导航"
          aria-expanded={navOpen}
          onClick={() => setNavOpen((v) => !v)}
        >
          ☰
        </button>
        <NotificationStrip
          security={security}
          logs={bannerLogs}
          dismissed={bannerDismissed}
          onDismiss={(pid) => setBannerDismissed((prev) => [...prev, pid])}
          onGoDetail={() => { window.location.hash = 'observe'; }}
        />
        {page === 'providers' && <ProvidersPage />}
        {page === 'overview' && <OverviewPage />}
        {page === 'routes' && <RoutesPage />}
        {page === 'observe' && <ObservePage />}
        {page === 'settings' && <SettingsPage />}
        {page === 'test' && <TestConsolePage />}
        {page === 'radar' && <FreeRadarPage />}
        {page === 'fingerprint' && <FingerprintPage />}
        {page === 'assistant' && <AssistantPage />}
        {page === 'agent2api' && <Agent2ApiPage />}
      </main>
      </div>
    </>
  );
}
