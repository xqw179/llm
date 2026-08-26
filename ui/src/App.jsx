import { useState, useEffect } from 'react';
import { api, getLocalKey, setLocalKey } from './api.js';
import ProvidersPage from './pages/ProvidersPage.jsx';
import RoutesPage from './pages/RoutesPage.jsx';
import HealthPage from './pages/HealthPage.jsx';
import LogsPage from './pages/LogsPage.jsx';
import TestConsolePage from './pages/TestConsolePage.jsx';

const PAGES = [
  { id: 'providers', label: 'Providers' },
  { id: 'routes', label: 'Models / Routing' },
  { id: 'health', label: 'Health' },
  { id: 'logs', label: 'Logs' },
  { id: 'test', label: '测试控制台' },
];

export default function App() {
  const [page, setPage] = useState('providers');
  const [pingOk, setPingOk] = useState(null);
  const [keyInput, setKeyInput] = useState(getLocalKey());

  useEffect(() => {
    api.ping().then(() => setPingOk(true)).catch(() => setPingOk(false));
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
              onClick={() => setPage(p.id)}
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
          <input
            style={{ width: '100%', marginBottom: 6 }}
            type="password"
            placeholder="local_api_key"
            value={keyInput}
            onChange={(e) => setKeyInput(e.target.value)}
          />
          <button className="btn secondary" style={{ width: '100%' }} onClick={() => setLocalKey(keyInput)}>
            保存
          </button>
        </div>
      </aside>
      <main className="main">
        {page === 'providers' && <ProvidersPage />}
        {page === 'routes' && <RoutesPage />}
        {page === 'health' && <HealthPage />}
        {page === 'logs' && <LogsPage />}
        {page === 'test' && <TestConsolePage />}
      </main>
    </div>
  );
}
