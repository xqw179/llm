import { useEffect, useRef, useState } from 'react';
import { api } from '../api.js';

// 模型指纹检测：让模型凭第一反应写几百个 1–355 的整数，用数字分布指纹反查
// 接口背后真正是哪个模型。它回答的是"这条上游到底给的是什么"——中转站声称
// 提供某模型、实际接另一个是常态，而路由页只记录声明，这里给出证据。
//
// 检测在服务端以子进程方式跑（调用 lmfpd CLI），一次要几分钟，所以这里是
// 入队 + 轮询：发起后立刻返回，有任务在跑时按秒轮询进度。
const STATUS_LABEL = {
  queued: '排队中',
  running: '检测中',
  done: '完成',
  failed: '失败',
  cancelled: '已取消',
};

const STATUS_BADGE = {
  queued: 'muted',
  running: 'warn',
  done: 'ok',
  failed: 'err',
  cancelled: 'muted',
};

function pct(value) {
  return Number.isFinite(value) ? `${(value * 100).toFixed(1)}%` : '—';
}

function timeLabel(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? '—' : d.toLocaleString();
}

// 置信度只在"三条有效样本"时才有意义；FPD 用 probability_status 标注这一点。
// 单轮两样本只给排名不给置信度，界面必须如实呈现，不能把排名当结论。
function confidenceLabel(summary) {
  if (!summary) return '—';
  if (summary.probability_status === 'reference_calibrated') return pct(summary.probability);
  if (summary.probability_status === 'unavailable') return '无（样本不足）';
  return summary.probability == null ? '—' : pct(summary.probability);
}

export default function FingerprintPage() {
  const [models, setModels] = useState([]);
  const [runs, setRuns] = useState([]);
  const [status, setStatus] = useState(null);
  const [enabled, setEnabled] = useState(true);
  const [model, setModel] = useState('');
  const [targets, setTargets] = useState([]);
  // 目标身份 = 站点 + 上游模型：同一站点在同一个模型下可以挂多个上游，
  // 只存 provider_id 无法区分下拉项，也无法告诉服务端要检测哪一条。
  const [targetId, setTargetId] = useState('');
  const target = targets.find((t) => t.target_id === targetId) || null;
  const [rounds, setRounds] = useState(1);
  const [tokenizer, setTokenizer] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [expanded, setExpanded] = useState('');
  const modelRef = useRef('');

  modelRef.current = model;

  async function load() {
    try {
      const data = await api.fingerprint();
      setEnabled(data.enabled !== false);
      setStatus(data.status);
      setRuns(data.runs || []);
      setModels(data.models || []);
      setModel((cur) => (cur && (data.models || []).includes(cur) ? cur : (data.models || [])[0] || ''));
    } catch (e) {
      setError(e.message);
    }
  }

  useEffect(() => { load(); }, []);

  // 有任务在跑/排队时快轮询，空闲时慢轮询——检测耗时以分钟计，空闲时没必要
  // 每秒打一次接口。
  useEffect(() => {
    const active = status?.running || (status?.queued || 0) > 0;
    const timer = setInterval(load, active ? 3000 : 15000);
    return () => clearInterval(timer);
  }, [status?.running, status?.queued]);

  useEffect(() => {
    if (!model) { setTargets([]); setTargetId(''); return; }
    let stop = false;
    api.fingerprintTargets(model)
      .then((data) => {
        if (stop || modelRef.current !== model) return;
        const next = data.targets || [];
        setTargets(next);
        // 旧选择在新模型里可能不存在（或指向另一条上游）：失效就回到「自动」
        setTargetId((cur) => (next.some((t) => t.target_id === cur) ? cur : ''));
      })
      .catch(() => { if (!stop) setTargets([]); });
    return () => { stop = true; };
  }, [model]);

  async function start() {
    if (!model || busy) return;
    setBusy(true);
    setError('');
    try {
      await api.runFingerprint({
        model,
        provider_id: target?.provider_id,
        // 上游与网关模型 ID 相同时不必传（服务端会取该站点第一条）
        upstream_model: target && target.upstream_mapped ? target.upstream_model : undefined,
        rounds,
        count: 3,
        tokenizer,
      });
      await load();
    } catch (e) {
      setError(`发起检测失败：${e.message}`);
    } finally {
      setBusy(false);
    }
  }

  async function cancel(id) {
    try {
      await api.cancelFingerprint(id);
      await load();
    } catch (e) {
      setError(e.message);
    }
  }

  async function clearAll() {
    if (!confirm('清空全部检测记录与报告文件？此操作不可撤销。')) return;
    try {
      await api.clearFingerprints();
      await load();
    } catch (e) {
      setError(e.message);
    }
  }

  const running = status?.running;

  return (
    <div>
      <div className="row between">
        <h2>
          模型指纹 <span className="badge muted" style={{ fontSize: 11, verticalAlign: 'middle' }}>扩展功能</span>
        </h2>
        <span className="observe-hint">
          {status?.available === false ? '检测器未安装' : `队列：${status?.queued || 0} 等待`}
        </span>
      </div>
      <p className="page-hint">
        让模型随手写几百个 1–355 的整数，用数字分布指纹核对接口背后真正是哪个模型。
        定点检测会把请求钉在单个 provider 上（走 /v1/pin），因此结果不受优先级与故障转移影响。
        结果只是参考库内的排序，不是身份证明——固定参数、多跑几轮再下结论。
      </p>

      {!enabled && (
        <div className="alert err">指纹检测已关闭（gateway.fingerprint_enabled = false）。在设置里重新打开后可用。</div>
      )}
      {status?.available === false && (
        <div className="alert err">
          指纹检测器未安装：npm 可选依赖 lmfpd 缺失。在网关目录运行 <code>npm install</code> 后重启网关。
        </div>
      )}
      {error && <div className="alert err">{error}</div>}

      <div className="card">
        <div className="form-grid">
          <label>模型</label>
          <select value={model} onChange={(e) => setModel(e.target.value)} style={{ maxWidth: 360 }} disabled={!enabled || busy}>
            {models.length === 0 && <option value="">（先去 Models / Routing 配置模型）</option>}
            {models.map((m) => <option key={m} value={m}>{m}</option>)}
          </select>
        </div>
        <div className="form-grid">
          <label>检测目标</label>
          <select value={targetId} onChange={(e) => setTargetId(e.target.value)} style={{ maxWidth: 420 }} disabled={!enabled || busy}>
            <option value="">自动（按路由优先级）</option>
            {targets.map((t) => (
              <option key={t.target_id} value={t.target_id} disabled={!t.supported}>
                P{t.priority ?? '-'} {t.provider_name}（{t.provider_id}）
                {t.upstream_mapped ? ` → ${t.upstream_model}` : ''}
                {t.supported ? '' : ' · 不可检测'}
              </option>
            ))}
          </select>
        </div>
        <div className="form-grid">
          <label>轮数</label>
          <span className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
            <select value={rounds} onChange={(e) => setRounds(Number(e.target.value))} disabled={!enabled || busy} style={{ maxWidth: 120 }}>
              <option value={1}>1 轮（快速）</option>
              <option value={3}>3 轮（推荐）</option>
              <option value={5}>5 轮（更稳）</option>
            </select>
            <label className="row" style={{ gap: 6, fontSize: 13, color: 'var(--muted)' }}>
              <input type="checkbox" checked={tokenizer} onChange={(e) => setTokenizer(e.target.checked)} disabled={!enabled || busy} />
              附带分词器探测（多发约 12 个请求）
            </label>
          </span>
        </div>
        <div className="row" style={{ marginTop: 12, gap: 8, alignItems: 'center' }}>
          <button className="btn" onClick={start} disabled={!enabled || !model || busy || status?.available === false}>
            {busy ? '发起中…' : '开始检测'}
          </button>
          {runs.length > 0 && (
            <button className="btn secondary" onClick={clearAll} disabled={Boolean(running)}>清空记录</button>
          )}
          <span className="observe-hint">
            每轮 3 个样本、每样本约 300 个整数，按次计费的上游照常扣费。
          </span>
        </div>
      </div>

      {running && (
        <div className="card compact">
          <div className="row between">
            <span>
              正在检测 <code>{running.model}</code>
              {running.provider_id
                ? ` · 定点 ${running.provider_id}${running.upstream_model && running.upstream_model !== running.model ? ` → ${running.upstream_model}` : ''}`
                : ' · 自动路由'}
              <span className="observe-hint">（开始于 {timeLabel(running.started_at)}）</span>
            </span>
            <button className="btn secondary" onClick={() => cancel(running.id)}>取消</button>
          </div>
        </div>
      )}

      {runs.length > 0 && (
        <div className="card">
          <div className="row between" style={{ marginBottom: 10 }}>
            <strong>检测记录（{runs.length}）</strong>
          </div>
          <div className="table-scroll">
            <table>
              <thead>
                <tr>
                  <th>时间</th>
                  <th>模型</th>
                  <th>目标</th>
                  <th>判定</th>
                  <th>家族</th>
                  <th>置信度</th>
                  <th>分词器</th>
                  <th>状态</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {runs.map((run) => {
                  const s = run.summary;
                  const open = expanded === run.id;
                  return (
                    <>
                      <tr key={run.id}>
                        <td>{timeLabel(run.created_at)}</td>
                        <td><code>{run.model}</code></td>
                        <td>
                          {run.provider_id ? <code>{run.provider_id}</code> : '自动'}
                          {/* 同站点多上游：记录里必须显示钉的是哪一个，否则事后分不清 */}
                          {run.provider_id && run.upstream_model && run.upstream_model !== run.model && (
                            <span className="upstream-model-chip route-health-upstream" title="本次检测钉住的上游模型">→ {run.upstream_model}</span>
                          )}
                        </td>
                        <td>{s?.prediction || '—'}</td>
                        <td>{s?.family || '—'}</td>
                        <td>{confidenceLabel(s)}</td>
                        <td>
                          {s?.tokenizer
                            ? <span className={`badge ${s.tokenizer.status === 'consistent' ? 'ok' : 'warn'}`}>{s.tokenizer.id} · {s.tokenizer.status === 'consistent' ? '一致' : s.tokenizer.status}</span>
                            : '—'}
                        </td>
                        <td>
                          <span className={`badge ${STATUS_BADGE[run.status] || 'muted'}`}>{STATUS_LABEL[run.status] || run.status}</span>
                          {run.status === 'running' && <button className="btn secondary" style={{ marginLeft: 6, padding: '2px 8px', fontSize: 12 }} onClick={() => cancel(run.id)}>取消</button>}
                        </td>
                        <td>
                          {(run.status === 'done' || (run.status === 'cancelled' && s)) && (
                            <button className="btn secondary" style={{ padding: '2px 8px', fontSize: 12 }} onClick={() => setExpanded(open ? '' : run.id)}>
                              {open ? '收起' : '明细'}
                            </button>
                          )}
                        </td>
                      </tr>
                      {run.status === 'failed' && run.error && (
                        <tr key={`${run.id}-err`}>
                          <td colSpan={9} style={{ color: 'var(--err)', fontSize: 12 }}>{run.error}</td>
                        </tr>
                      )}
                      {open && s && (
                        <tr key={`${run.id}-detail`}>
                          <td colSpan={9}>
                            <div className="detail-grid">
                              <div><b>轮数</b><span>{s.rounds_scored} / {s.rounds_completed} 轮有评分</span></div>
                              <div><b>排名分</b><span>{Number.isFinite(s.ranking_score) ? s.ranking_score.toFixed(3) : '—'}</span></div>
                              <div><b>证据</b><span>{s.evidence_label || '—'}</span></div>
                              <div><b>检测入口</b><span><code>{run.base_url}</code></span></div>
                            </div>
                            {s.candidates?.length > 0 && (
                              <table style={{ marginTop: 8 }}>
                                <thead>
                                  <tr><th>候选</th><th>家族</th><th>分数</th><th>概率</th></tr>
                                </thead>
                                <tbody>
                                  {s.candidates.map((c) => (
                                    <tr key={`${run.id}-${c.model}`}>
                                      <td>{c.model || '—'}</td>
                                      <td>{c.family || '—'}</td>
                                      <td>{Number.isFinite(c.score) ? c.score.toFixed(3) : '—'}</td>
                                      <td>{c.probability == null ? '—' : pct(c.probability)}</td>
                                    </tr>
                                  ))}
                                </tbody>
                              </table>
                            )}
                            {s.evidence_reason && <div className="observe-hint" style={{ marginTop: 6 }}>{s.evidence_reason}</div>}
                          </td>
                        </tr>
                      )}
                    </>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </div>
  );
}
