import { useEffect, useRef, useState } from 'react';
import { api } from '../api.js';

// 「免费雷达」是区别于常规管理页（Providers / Routing 都是静态配置）的扩展工具：
// 每次点击都向上游发起一轮真实探活请求，回答的是“此刻”哪些免费模型真正可调。
// 中转站的免费名单限时上下架、随时变动，静态名单必然过期，所以这里每次都是
// 现场扫描，结果只代表扫描那一刻的真实状态。
export default function FreeRadarPage() {
  const [providers, setProviders] = useState([]);
  const [targetId, setTargetId] = useState('');
  const [scanning, setScanning] = useState(false);
  const [scannedAt, setScannedAt] = useState(null);
  const [result, setResult] = useState(null);        // 后端 probe-free 响应
  const [routedModels, setRoutedModels] = useState(() => new Set());
  const [error, setError] = useState('');
  // 结果缓存到 localStorage：扫描要几十秒，刷新页面就清空等于每次都要重扫。
  const [cached, setCached] = useState(false);
  const restoredRef = useRef(false);

  // 恢复上次结果（只在首屏做一次，且不覆盖用户随后手动切换的目标）
  useEffect(() => {
    try {
      const saved = JSON.parse(localStorage.getItem(CACHE_KEY) || 'null');
      if (saved?.targetId && saved?.data) {
        restoredRef.current = true;
        setTargetId(saved.targetId);
        setResult(saved.data);
        setScannedAt(new Date(saved.at));
        setCached(true);
      }
    } catch { /* 缓存损坏就当没有 */ }
  }, []);

  useEffect(() => {
    api.listProviders().then((list) => {
      setProviders(list.filter((p) => p.type === 'openai-chat'));
    }).catch((e) => setError(e.message));
  }, []);

  // 默认选中名字带 zen 的 provider（本扩展的典型对象），否则第一个启用的
  useEffect(() => {
    if (providers.length === 0 || targetId || restoredRef.current) return;
    const preferred = providers.find((p) => /zen/i.test(p.id) && p.enabled !== false)
      || providers.find((p) => p.enabled !== false)
      || providers[0];
    if (preferred) setTargetId(preferred.id);
  }, [providers]); // eslint-disable-line react-hooks/exhaustive-deps

  function markRouted(target, modelIds) {
    setRoutedModels((prev) => {
      const next = new Set(prev);
      for (const m of modelIds) next.add(`${target}/${m}`);
      return next;
    });
  }

  async function refreshRoutedFlags(target, modelIds) {
    try {
      const routes = await api.listRoutes();
      markRouted(target, modelIds.filter((m) => (routes[m] || []).some((r) => r.provider_id === target)));
    } catch { /* 标记失败不影响主流程 */ }
  }

  async function scan() {
    if (!targetId || scanning) return;
    setScanning(true);
    setError('');
    setResult(null);
    try {
      const data = await api.probeFree(targetId);
      setResult(data);
      setScannedAt(new Date());
      setCached(false);
      try {
        localStorage.setItem(CACHE_KEY, JSON.stringify({ targetId, at: Date.now(), data }));
      } catch { /* 存不下不影响本次结果 */ }
      markRouted(targetId, data.free);
    } catch (e) {
      setError(`扫描失败：${e.message}`);
    } finally {
      setScanning(false);
    }
  }

  // 免费模型写入路由：已有其他渠道时追加为最低优先级备份，不顶掉主用
  async function routeModel(model, providerId) {
    const routes = await api.listRoutes();
    const list = routes[model] || [];
    if (list.some((r) => r.provider_id === providerId)) return false;
    await api.setRoute(model, [...list, { provider_id: providerId, priority: list.length + 1, enabled: true }]);
    return true;
  }

  async function addOne(model) {
    try {
      if (await routeModel(model, targetId)) markRouted(targetId, [model]);
    } catch (e) {
      setError(e.message);
    }
  }

  async function addAllFree() {
    let okCount = 0;
    for (const model of result.free) {
      try {
        if (await routeModel(model, targetId)) okCount++;
        markRouted(targetId, [model]);
      } catch (e) {
        setError(e.message);
        break;
      }
    }
    if (okCount > 0) alert(`已把 ${okCount} 个免费模型写入路由`);
  }

  const isRouted = (m) => routedModels.has(`${targetId}/${m}`);

  return (
    <div>
      <div className="row between">
        <h2>
          免费雷达 <span className="badge muted" style={{ fontSize: 11, verticalAlign: 'middle' }}>扩展功能</span>
        </h2>
        {scannedAt && <span style={{ color: 'var(--muted)', fontSize: 12 }}>上次扫描：{scannedAt.toLocaleTimeString()}</span>}
      </div>
      <p style={{ color: 'var(--muted)', fontSize: 13, marginTop: -4 }}>
        逐个向上游真实发一条最小请求探活，回答「此刻」哪些免费模型可调——免费名单限时上下架，
        这里显示的永远是扫描那一刻的真实状态，不是静态名单。扫描约需几十秒。
      </p>
      {error && <div className="alert err">{error}</div>}

      <div className="card">
        <div className="form-grid">
          <label>目标上游</label>
          <select value={targetId} onChange={(e) => setTargetId(e.target.value)} style={{ maxWidth: 320 }}>
            {providers.map((p) => (
              <option key={p.id} value={p.id}>{p.id}（{p.name}）</option>
            ))}
          </select>
          <button className="btn" disabled={!targetId || scanning} onClick={scan}>
            {scanning ? '探测中…（逐个发真实请求，请稍候）' : '开始扫描'}
          </button>
        </div>

        {!result && !scanning && (
          <div className="radar-empty">
            <div className="radar-empty-title">还没有扫描结果</div>
            <ul>
              <li>扫描会对选中上游的全部模型逐个发一条最小请求（16 输出 token），约 20–40 秒。</li>
              <li>结果分三类：可直接调用、需要有效 key、已下线或拒绝——只有第一类会给「加入路由」入口。</li>
              <li>免费名单随时上下架，结果只代表扫描那一刻；上次结果会缓存在本地，刷新页面不丢。</li>
            </ul>
          </div>
        )}

        {result && !scanning && (
          <div style={{ marginTop: 16 }}>
            <div className="row between" style={{ marginBottom: 10 }}>
              <strong>
                匿名/当前凭证可直接调用：{result.free.length} / {result.scanned} 个模型
                {cached && <span className="badge muted" style={{ marginLeft: 8, fontSize: 11 }}>缓存结果，点「开始扫描」刷新</span>}
              </strong>
              {result.free.length > 0 && (
                <button className="btn secondary" onClick={addAllFree}>全部加入路由</button>
              )}
            </div>

            {result.free.length > 0 ? (
              <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
                {result.free.map((m) => (
                  <span key={m} className="row" style={{ gap: 6, border: '1px solid var(--border)', borderRadius: 999, padding: '4px 6px 4px 12px' }}>
                    <code>{m}</code>
                    <button
                      className="btn secondary"
                      style={{ padding: '2px 10px', fontSize: 12 }}
                      disabled={isRouted(m)}
                      onClick={() => addOne(m)}
                    >
                      {isRouted(m) ? '已入路由' : '加入路由'}
                    </button>
                  </span>
                ))}
              </div>
            ) : (
              <div style={{ color: 'var(--muted)' }}>此上游此刻没有任何可直接调用的免费模型。</div>
            )}

            {result.requires_key?.length > 0 && (
              <div style={{ marginTop: 14 }}>
                <div style={{ fontSize: 12, color: 'var(--muted)', marginBottom: 4 }}>需要有效 key 或受限（{result.requires_key.length}）：不展示操作入口，避免误配死路由</div>
                <div style={{ color: 'var(--muted)', fontSize: 12, lineHeight: 1.7 }}>{result.requires_key.join('、')}</div>
              </div>
            )}
            {result.unavailable?.length > 0 && (
              <div style={{ marginTop: 10 }}>
                <div style={{ fontSize: 12, color: 'var(--muted)', marginBottom: 4 }}>暂不可调（已下线或拒绝，{result.unavailable.length}）：</div>
                <div style={{ color: 'var(--muted)', fontSize: 12, lineHeight: 1.7 }}>{result.unavailable.join('、')}</div>
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

const CACHE_KEY = 'llgw_radar_last';
