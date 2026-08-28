import { useState, useEffect } from 'react';
import { api, getLocalKey, setLocalKey } from './api.js';
import ProvidersPage from './pages/ProvidersPage.jsx';
import RoutesPage from './pages/RoutesPage.jsx';
import ObservePage from './pages/ObservePage.jsx';
import TestConsolePage from './pages/TestConsolePage.jsx';
import FreeRadarPage from './pages/FreeRadarPage.jsx';
import CopyButton from './components/CopyButton.jsx';

const PAGES = [
  { id: 'providers', label: 'Providers' },
  { id: 'routes', label: 'Models / Routing' },
  { id: 'observe', label: '观测' },
  { id: 'test', label: '测试控制台' },
  { id: 'radar', label: '免费雷达 ⚡' }, // 扩展功能：上游免费模型实时探活
];

function pageFromHash() {
  const h = window.location.hash.replace(/^#\/?/, '');
  return PAGES.some((p) => p.id === h) ? h : 'providers';
}

export default function App() {
  const [page, setPage] = useState(pageFromHash);
  const [pingOk, setPingOk] = useState(null);
  const [keyInput, setKeyInput] = useState(getLocalKey());

  useEffect(() => {
    api.ping().then(() => setPingOk(true)).catch(() => setPingOk(false));
  }, []);

  useEffect(() => {
    const onHash = () => setPage(pageFromHash());
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);

  return (
    <div className="app">
      <aside className="sidebar">
        <h1>Local LLM Gateway</h1>
        <nav>
          {PAGES.map((p) => (
            <button
              key={p.id}
              className={page === p.id ? 'active' : ''}
              onClick={() => { window.location.hash = p.id; }}
            >
              {p.label}
            </button>
          ))}
        </nav>
        <div style={{ padding: '16px', borderTop: '1px solid var(--border)', marginTop: 12 }}>
          <div style={{ fontSize: 12, color: 'var(--muted)', marginBottom: 6 }}>
            网关状态：{pingOk == null ? '检测中…' : pingOk ? <span className="badge ok">在线</span> : <span className="badge err">离线</span>}
          </div>
          <div style={{ fontSize: 12, color: 'var(--muted)', marginBottom: 4 }}>本地网关 Key</div>
          <div className="row" style={{ marginBottom: 6, flexWrap: 'nowrap' }}>
            <input
              style={{ flex: 1, minWidth: 0 }}
              type="password"
              placeholder="local_api_key"
              value={keyInput}
              onChange={(e) => setKeyInput(e.target.value)}
            />
            <CopyButton text={keyInput} title="复制本地网关 Key" />
          </div>
          <button className="btn secondary" style={{ width: '100%' }} onClick={() => setLocalKey(keyInput)}>
            保存
          </button>
        </div>
      </aside>
      <main className="main">
        {page === 'providers' && <ProvidersPage />}
        {page === 'routes' && <RoutesPage />}
        {page === 'observe' && <ObservePage />}
        {page === 'test' && <TestConsolePage />}
        {page === 'radar' && <FreeRadarPage />}
      </main>
    </div>
  );
}
