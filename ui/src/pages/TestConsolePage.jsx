import { useEffect, useMemo, useState } from 'react';
import { api } from '../api.js';
import { confirmAction } from '../confirm.jsx';
import { routeEntryKey, normalizeUpstreamModel, describeRouteEntry, uniqueRouteEntries } from '../routeIdentity.js';

// 路由条目身份 = provider + upstream_model。同一站点在同一模型下可以挂多条
// 不同的上游模型，测试台的「定点测试」和「批量测试」都必须按这个身份区分，
// 否则两条只会测到同一条（第一条）。

function resultText(item) {
  if (item.status === 'success') return '成功';
  if (item.status === 'testing') return '测试中…';
  if (item.status === 'pending') return '待测试';
  return '失败';
}

// provider type -> 测试入口协议，切换模型时自动对齐，避免拿 chat 协议去敲
// anthropic provider（会以奇怪的错误收场）
const KIND_BY_TYPE = {
  'openai-chat': 'chat',
  'openai-responses': 'responses',
  'anthropic-messages': 'messages',
};

// 从三种协议的透传响应里把模型实际回复的文本抠出来，不用翻原始 JSON
function extractReply(body, kind) {
  if (!body || typeof body !== 'object') return '';
  try {
    if (kind === 'responses') {
      const msg = (body.output || []).find((o) => o.type === 'message');
      return (msg?.content || []).filter((c) => c.type === 'output_text')
        .map((c) => c.text || '').join('');
    }
    if (kind === 'messages') {
      return (body.content || []).filter((c) => c.type === 'text')
        .map((c) => c.text || '').join('');
    }
    const content = body.choices?.[0]?.message?.content;
    if (typeof content === 'string') return content;
    if (Array.isArray(content)) return content.map((c) => c?.text ?? '').join('');
    return '';
  } catch { return ''; }
}

function elapsedLabel(ms) {
  return ms == null ? '' : `${Math.round(ms)} ms`;
}

export default function TestConsolePage() {
  const [routes, setRoutes] = useState({});
  const [providers, setProviders] = useState([]);
  const [model, setModel] = useState('');
  const [kind, setKind] = useState('chat');
  // 定点测试的目标：'auto' 或路由条目身份 key（provider::upstream）
  const [targetKey, setTargetKey] = useState('auto');
  const [prompt, setPrompt] = useState('Reply with exactly OK');
  const [maxTokens, setMaxTokens] = useState(512);
  const [result, setResult] = useState(null);
  const [loading, setLoading] = useState(false);
  const [batchResults, setBatchResults] = useState(null);
  const [batchRunning, setBatchRunning] = useState(false);
  const [loadError, setLoadError] = useState('');

  async function load() {
    setLoadError('');
    try {
      const [nextRoutes, nextProviders] = await Promise.all([api.listRoutes(), api.listProviders()]);
      const prefill = sessionStorage.getItem('llgw_test_prefill');
      if (prefill) sessionStorage.removeItem('llgw_test_prefill');
      setRoutes(nextRoutes);
      setProviders(nextProviders);
      const ids = Object.keys(nextRoutes).sort((a, b) => a.localeCompare(b));
      if (prefill && ids.includes(prefill)) setModel(prefill);
      else setModel((current) => current && ids.includes(current) ? current : ids[0] || '');
    } catch (e) {
      setLoadError(e.message);
    }
  }

  useEffect(() => { load(); }, []);

  const providerMap = new Map(providers.map((provider) => [provider.id, provider]));
  const targets = useMemo(() => uniqueRouteEntries(model, routes[model]), [routes, model]);
  const targetByKey = useMemo(
    () => new Map(targets.map((entry) => [routeEntryKey(model, entry), entry])),
    [targets, model],
  );
  const busy = loading || batchRunning;
  const completed = batchResults?.filter((item) => item.status === 'success' || item.status === 'failed').length || 0;
  const pinned = targetKey === 'auto' ? null : targetByKey.get(targetKey) || null;

  async function run() {
    if (!model || batchRunning) return;
    setLoading(true);
    setResult(null);
    setBatchResults(null);
    const started = performance.now();
    try {
      const res = await api.test({
        model,
        kind,
        prompt,
        max_tokens: positiveTokens(),
        ...targetParams(pinned),
      });
      setResult({ ok: true, body: res, reply: extractReply(res, kind), ms: performance.now() - started });
    } catch (e) {
      setResult({ ok: false, status: e.status, body: e.body || { error: e.message }, ms: performance.now() - started });
    } finally {
      setLoading(false);
    }
  }

  function positiveTokens() {
    const n = Number(maxTokens);
    return Number.isFinite(n) && n > 0 ? n : 512;
  }

  // 定向请求参数：点了具体条目才带 provider_id；该条目的 upstream_model 与网关
  // 模型 ID 不同时一并带上，服务端据此只测那一条。
  function targetParams(entry) {
    if (!entry) return {};
    const upstream = normalizeUpstreamModel(model, entry.upstream_model);
    return { provider_id: entry.provider_id, ...(upstream ? { upstream_model: upstream } : {}) };
  }

  async function runAllProviders() {
    if (!model || targets.length === 0 || loading || batchRunning) return;
    if (!(await confirmAction({
      title: '批量测试',
      message: `将按优先级逐个测试模型「${model}」的 ${targets.length} 条路由（同一站点的不同上游模型分别测试）。每条都会真实请求上游，可能产生费用。`,
      confirmText: '开始测试',
    }))) return;

    setResult(null);
    setBatchRunning(true);
    setBatchResults(targets.map((entry) => ({
      key: routeEntryKey(model, entry),
      providerId: entry.provider_id,
      upstreamModel: normalizeUpstreamModel(model, entry.upstream_model),
      priority: entry.priority,
      status: 'pending',
      body: null,
      error: '',
    })));

    for (const entry of targets) {
      const key = routeEntryKey(model, entry);
      setBatchResults((prev) => prev.map((item) => item.key === key
        ? { ...item, status: 'testing', error: '' }
        : item));
      const t0 = performance.now();
      try {
        const body = await api.test({
          model,
          kind,
          prompt,
          max_tokens: positiveTokens(),
          ...targetParams(entry),
        });
        const ms = performance.now() - t0;
        setBatchResults((prev) => prev.map((item) => item.key === key
          ? { ...item, status: 'success', body, reply: extractReply(body, kind), ms }
          : item));
      } catch (e) {
        const ms = performance.now() - t0;
        setBatchResults((prev) => prev.map((item) => item.key === key
          ? { ...item, status: 'failed', body: e.body || null, error: e.message, ms }
          : item));
      }
    }
    setBatchRunning(false);
  }

  // 切模型时若当前协议在该路由的 provider 类型里都对应不上，就对齐到首个
  // provider 的协议；用户手动选过的合法协议不会被覆盖；旧模型的定点目标
  // 对新模型无效，一并重置回「自动」
  function selectModel(value) {
    setModel(value);
    setResult(null);
    setBatchResults(null);
    setTargetKey('auto');
    const entries = uniqueRouteEntries(value, routes[value]);
    const kinds = new Set(entries.map((e) => KIND_BY_TYPE[providers.find((p) => p.id === e.provider_id)?.type] || null)
      .filter(Boolean));
    if (!kinds.has(kind)) {
      const first = [...kinds][0];
      if (first) setKind(first);
    }
  }

  return (
    <div className="test-console-page">
      <h2>测试控制台</h2>
      <p className="page-hint">
        单次测试按模型路由优先级请求；批量测试会绕过故障转移，逐个验证该模型的每条路由
        （同一站点的不同上游模型分别测试）。
      </p>

      <div className="card test-form-card">
        {loadError && (
          <div className="alert err test-load-error">
            <span>{loadError}</span>
            <button className="btn secondary" type="button" onClick={load}>重试加载</button>
          </div>
        )}
        <div className="form-grid">
          <label>模型</label>
          <select disabled={busy} value={model} onChange={(e) => selectModel(e.target.value)}>
            {Object.keys(routes).length === 0 && <option value="">（先去 Routing 页配置模型）</option>}
            {Object.keys(routes).sort((a, b) => a.localeCompare(b)).map((m) => <option key={m} value={m}>{m}</option>)}
          </select>
        </div>
        <div className="form-grid">
          <label>路由条目</label>
          <select disabled={busy || targets.length === 0} value={targetKey} onChange={(e) => { setTargetKey(e.target.value); setResult(null); setBatchResults(null); }}>
            <option value="auto">自动（按优先级故障转移）</option>
            {targets.map((entry) => {
              const p = providers.find((x) => x.id === entry.provider_id);
              const key = routeEntryKey(model, entry);
              const upstream = normalizeUpstreamModel(model, entry.upstream_model);
              const off = entry.enabled === false;
              return (
                <option key={key} value={key}>
                  P{entry.priority ?? '-'} {p?.name || entry.provider_id}（{entry.provider_id}）
                  {upstream ? ` → ${upstream}` : ''}{off ? ' · 已禁用' : ''}
                </option>
              );
            })}
          </select>
        </div>
        <div className="form-grid">
          <label>入口协议</label>
          <select disabled={busy} value={kind} onChange={(e) => { setKind(e.target.value); setResult(null); setBatchResults(null); }}>
            <option value="chat">OpenAI Chat (/v1/chat/completions)</option>
            <option value="responses">OpenAI Responses (/v1/responses)</option>
            <option value="messages">Anthropic Messages (/v1/messages)</option>
          </select>
        </div>
        <div className="form-grid">
          <label>Prompt</label>
          <input className="test-prompt" disabled={busy} value={prompt} onChange={(e) => setPrompt(e.target.value)} />
        </div>
        <div className="form-grid">
          <label>max_tokens</label>
          <span className="row test-token-field">
            <input type="number" disabled={busy} value={maxTokens} onChange={(e) => setMaxTokens(e.target.value)} />
            <span className="observe-hint">默认 512；推理模型在过小值下可能因输出截断报 400。</span>
          </span>
        </div>
        <div className="row test-actions">
          <button className="btn" onClick={run} disabled={loading || batchRunning || !model}>
            {loading ? '请求中…' : '发送测试请求'}
          </button>
          <button className="btn secondary" onClick={runAllProviders} disabled={loading || batchRunning || targets.length === 0}>
            {batchRunning ? `批量测试中（${completed}/${targets.length}）` : `测试全部路由条目（${targets.length}）`}
          </button>
        </div>
        <div className="test-scope-hint">
          当前模型路由：{targets.length ? targets.map((entry) => describeRouteEntry(model, entry)).join(' → ') : '暂无 provider'}
          {pinned && `；单次测试定点发往 ${describeRouteEntry(model, pinned)}，批量测试仍覆盖全部条目`}
        </div>
      </div>

      {result && (
        <div className="card test-result-card">
          <div className="row between" style={{ flexWrap: 'nowrap' }}>
            <div className={`alert ${result.ok ? 'ok' : 'err'}`} style={{ flex: 1, marginBottom: 0 }}>
              {result.ok ? '请求成功' : `请求失败${result.status ? ` (HTTP ${result.status})` : ''}`}
            </div>
            {result.ms != null && <span className="observe-hint">耗时 {elapsedLabel(result.ms)}</span>}
          </div>
          {result.reply && (
            <div className="test-reply">
              <div className="observe-hint">模型回复</div>
              <div className="test-reply-text">{result.reply}</div>
            </div>
          )}
          <pre>{JSON.stringify(result.body, null, 2)}</pre>
        </div>
      )}

      {batchResults && (
        <div className="card batch-test-card">
          <div className="row between batch-test-header">
            <strong>路由条目测试结果</strong>
            <span className="observe-hint">{batchRunning ? `已完成 ${completed} / ${targets.length}` : `完成 ${completed} / ${targets.length}`}</span>
          </div>
          <div className="batch-result-list">
            {batchResults.map((item) => {
              const provider = providerMap.get(item.providerId);
              return (
                <div className={`batch-result batch-result-${item.status}`} key={item.key}>
                  <div className="batch-result-head">
                    <span className="batch-result-name">P{item.priority ?? '-'} {provider?.name || item.providerId}</span>
                    <span className="batch-result-id">{item.providerId}</span>
                    {provider?.type && <span className="type-chip">{provider.type}</span>}
                    {item.upstreamModel && item.upstreamModel !== model && (
                      <span className="upstream-model-chip" title={`发往上游的模型名（与网关 ID 不同）`}>→ {item.upstreamModel}</span>
                    )}
                    <span className={`badge ${item.status === 'success' ? 'ok' : item.status === 'failed' ? 'err' : item.status === 'testing' ? 'warn' : 'muted'}`}>
                      {resultText(item)}
                    </span>
                    {item.ms != null && <span className="observe-hint">{elapsedLabel(item.ms)}</span>}
                  </div>
                  {item.status === 'failed' && <div className="batch-result-error">{item.error || '请求失败'}</div>}
                  {item.reply && (
                    <div className="batch-result-reply">
                      <span className="observe-hint">回复：</span>{item.reply}
                    </div>
                  )}
                  {item.body && (
                    <details className="batch-result-details">
                      <summary>查看原始响应</summary>
                      <pre>{JSON.stringify(item.body, null, 2)}</pre>
                    </details>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}
