import { useState, useEffect } from 'react';
import { api, getAdminKey, setAdminKey } from './api.js';
import ProvidersPage from './pages/ProvidersPage.jsx';
import RoutesPage from './pages/RoutesPage.jsx';
import ObservePage from './pages/ObservePage.jsx';
import TestConsolePage from './pages/TestConsolePage.jsx';
import FreeRadarPage from './pages/FreeRadarPage.jsx';
import OverviewPage from './pages/OverviewPage.jsx';
import CopyButton from './components/CopyButton.jsx';
import ToastHost from './toast.jsx';
import { toast } from './toast.jsx';
import ConfirmDialogHost from './confirm.jsx';
import FailureBanner from './components/FailureBanner.jsx';

const PAGES = [
  { id: 'overview', label: '首页总览' },
  { id: 'providers', label: 'Providers' },
  { id: 'routes', label: 'Models / Routing' },
  { id: 'observe', label: '观测' },
  { id: 'test', label: '测试控制台' },
  // 扩展功能：上游免费模型实时探活。低频工具，沉到侧栏底部
  { id: 'radar', label: '免费雷达 ⚡' },
];

function pageFromHash() {
  const h = window.location.hash.replace(/^#\/?/, '');
  return PAGES.some((p) => p.id === h) ? h : 'overview';
}

export default function App() {
  const [page, setPage] = useState(pageFromHash);
  const [navOpen, setNavOpen] = useState(false);
  const [pingOk, setPingOk] = useState(null);
  const [keyInput, setKeyInput] = useState(getAdminKey());
  const [security, setSecurity] = useState(null);
  // 全局故障横幅的数据源：App 层只拉轻量日志（30 条/30 秒），与观测页的
  // 3 秒重轮询解耦——横幅只需要「有没有 provider 连败」这一个信号。
  const [bannerLogs, setBannerLogs] = useState([]);
  const [bannerDismissed, setBannerDismissed] = useState([]);

  useEffect(() => {
    api.ping().then(() => setPingOk(true)).catch(() => setPingOk(false));
  }, []);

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
      {(security?.local_api_key_is_default || security?.admin_api_key_is_default || security?.admin_api_key_uses_local_fallback || security?.admin_api_key_required_for_remote) && (
        <div className="warning-banner" role="alert">
          ⚠ 网关凭据尚未安全配置。
          {security?.local_api_key_is_default && ' 请更换公开的 gateway.local_api_key。'}
          {security?.admin_api_key_is_default && ' 请更换公开的 gateway.admin_api_key。'}
          {security?.admin_api_key_uses_local_fallback && ' 管理端目前兼容复用 local_api_key，请配置独立 admin_api_key。'}
          {security?.admin_api_key_required_for_remote && ' 当前是非回环监听且未配置 admin_api_key，管理功能已关闭；请先编辑 config/providers.json。'}
        </div>
      )}
      <ToastHost />
      <ConfirmDialogHost />
      <div className="app">
        <aside className={`sidebar${navOpen ? ' open' : ''}`}>
        <h1>Local LLM Gateway</h1>
        <nav>
          {PAGES.slice(0, -1).map((p) => (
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
            {PAGES.slice(-1).map((p) => (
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
          <label htmlFor="admin-api-key" style={{ display: 'block', fontSize: 12, color: 'var(--muted)', marginBottom: 4 }}>
            管理面板 Key
          </label>
          <div className="row" style={{ marginBottom: 6, flexWrap: 'nowrap' }}>
            <input
              id="admin-api-key"
              style={{ flex: 1, minWidth: 0 }}
              type="password"
              placeholder="admin_api_key"
              value={keyInput}
              onChange={(e) => setKeyInput(e.target.value)}
            />
            <CopyButton text={keyInput} title="复制管理面板 Key" />
          </div>
          <button
            className="btn secondary"
            style={{ width: '100%' }}
            onClick={() => { setAdminKey(keyInput); toast.ok('管理面板 Key 已保存，请刷新页面'); }}
          >
            保存
          </button>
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
        <FailureBanner
          logs={bannerLogs}
          dismissed={bannerDismissed}
          onDismiss={(pid) => setBannerDismissed((prev) => [...prev, pid])}
          onGoDetail={() => { window.location.hash = 'observe'; }}
        />
        {page === 'providers' && <ProvidersPage />}
        {page === 'overview' && <OverviewPage />}
        {page === 'routes' && <RoutesPage />}
        {page === 'observe' && <ObservePage />}
        {page === 'test' && <TestConsolePage />}
        {page === 'radar' && <FreeRadarPage />}
      </main>
      </div>
    </>
  );
}
