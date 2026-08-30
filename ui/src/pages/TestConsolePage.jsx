import { useState, useEffect } from 'react';
import { api } from '../api.js';

export default function TestConsolePage() {
  const [models, setModels] = useState([]);
  const [model, setModel] = useState('');
  const [kind, setKind] = useState('chat');
  const [prompt, setPrompt] = useState('Reply with exactly OK');
  const [maxTokens, setMaxTokens] = useState(512);
  const [result, setResult] = useState(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    // 跨页跳转（观测页/路由页「测试」按钮）带来的预选模型优先于默认第一个
    const prefill = sessionStorage.getItem('llgw_test_prefill');
    if (prefill) sessionStorage.removeItem('llgw_test_prefill');
    api.listRoutes().then((r) => {
      const ids = Object.keys(r);
      setModels(ids);
      if (prefill && ids.includes(prefill)) setModel(prefill);
      else if (ids.length > 0) setModel(ids[0]);
    }).catch(() => {});
  }, []);

  async function run() {
    setLoading(true);
    setError('');
    setResult(null);
    try {
      const res = await api.test({ model, kind, prompt, max_tokens: Number(maxTokens) });
      setResult({ ok: true, body: res });
    } catch (e) {
      setResult({ ok: false, status: e.status, body: e.body });
    } finally {
      setLoading(false);
    }
  }

  return (
    <div>
      <h2>测试控制台</h2>
      <p style={{ color: 'var(--muted)', fontSize: 13 }}>
        对某个模型按三种客户端协议各发一次非流式探测请求，用于验证 provider 配置和路由是否生效。
      </p>
      <div className="card">
        <div className="form-grid">
          <label>模型</label>
          <select value={model} onChange={(e) => setModel(e.target.value)}>
            {models.length === 0 && <option value="">（先去 Routing 页配置模型）</option>}
            {models.map((m) => <option key={m} value={m}>{m}</option>)}
          </select>
        </div>
        <div className="form-grid">
          <label>入口协议</label>
          <select value={kind} onChange={(e) => setKind(e.target.value)}>
            <option value="chat">OpenAI Chat (/v1/chat/completions)</option>
            <option value="responses">OpenAI Responses (/v1/responses)</option>
            <option value="messages">Anthropic Messages (/v1/messages)</option>
          </select>
        </div>
        <div className="form-grid">
          <label>Prompt</label>
          <input value={prompt} onChange={(e) => setPrompt(e.target.value)} style={{ width: '100%' }} />
        </div>
        <div className="form-grid">
          <label>max_tokens</label>
          <span className="row">
            <input type="number" value={maxTokens} onChange={(e) => setMaxTokens(e.target.value)} style={{ width: 100 }} />
            <span style={{ fontSize: 12, color: 'var(--muted)' }}>
              默认 512：推理模型（如 gpt-5.6-luna）在过小 max_tokens 下会因输出被截断而报 400，并非配置错误
            </span>
          </span>
        </div>
        <button className="btn" onClick={run} disabled={loading || !model}>
          {loading ? '请求中…' : '发送测试请求'}
        </button>
      </div>

      {result && (
        <div className="card">
          <div className={`alert ${result.ok ? 'ok' : 'err'}`}>
            {result.ok ? '请求成功' : `请求失败${result.status ? ` (HTTP ${result.status})` : ''}`}
          </div>
          <pre>{JSON.stringify(result.body, null, 2)}</pre>
        </div>
      )}
    </div>
  );
}
