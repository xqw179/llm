import { useEffect, useRef, useState } from 'react';
import { api } from '../api.js';

// 网关助手：把脱敏后的网关状态交给外部 CLI agent 做只读分析。
// 刻意只提供固定模板，不开放自由 prompt——这是把 CLI 的能力限制在
// "分析网关"而不是"在本机执行任意任务"的关键约束。
const STATUS_LABEL = {
  queued: '排队中',
  running: '分析中',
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

function timeLabel(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? '—' : d.toLocaleString();
}

export default function AssistantPage() {
  const [data, setData] = useState(null);
  const [template, setTemplate] = useState('');
  const [models, setModels] = useState([]);
  const [model, setModel] = useState('reflection/beam:free');
  const [modelsLoading, setModelsLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [expanded, setExpanded] = useState('');
  const pollRef = useRef(null);

  async function load() {
    try {
      const res = await api.assistant();
      setData(res);
      setTemplate((cur) => (cur && res.templates.some((t) => t.id === cur) ? cur : res.templates[0]?.id || ''));
    } catch (e) {
      setError(e.message);
    }
  }

  useEffect(() => { load(); }, []);

  // 模型清单单独拉：CLI 的 --list-models 首次要 5 秒，不该挡住主界面渲染。
  useEffect(() => {
    let stop = false;
    setModelsLoading(true);
    api.assistantModels()
      .then((res) => {
        if (stop) return;
        setModels(res.models || []);
        // 默认优先选免费模型，避免误用付费额度
        const free = (res.models || []).find((m) => m.free && m.id === 'reflection/beam:free')
          || (res.models || []).find((m) => m.free);
        setModel((cur) => (cur && (res.models || []).some((m) => m.id === cur) ? cur : free?.id || cur));
      })
      .catch(() => { /* 拉不到就用手填 */ })
      .finally(() => { if (!stop) setModelsLoading(false); });
    return () => { stop = true; };
  }, []);

  // 有任务在跑/排队时快轮询，空闲时慢轮询
  useEffect(() => {
    const active = data?.status?.running || (data?.status?.queued || 0) > 0;
    const timer = setInterval(load, active ? 3000 : 20000);
    pollRef.current = timer;
    return () => clearInterval(timer);
  }, [data?.status?.running, data?.status?.queued]);

  async function start() {
    if (!template || busy) return;
    setBusy(true);
    setError('');
    try {
      await api.runAssistant({ template, model: model || undefined });
      await load();
    } catch (e) {
      setError(`发起失败：${e.message}`);
    } finally {
      setBusy(false);
    }
  }

  async function cancel(id) {
    try {
      await api.cancelAssistant(id);
      await load();
    } catch (e) {
      setError(e.message);
    }
  }

  async function clearAll() {
    if (!confirm('清空全部任务记录？')) return;
    try {
      await api.clearAssistant();
      await load();
    } catch (e) {
      setError(e.message);
    }
  }

  const enabled = data?.enabled !== false;
  const available = data?.status?.available !== false;
  const tasks = data?.tasks || [];
  const templates = data?.templates || [];
  const running = data?.status?.running;
  const current = templates.find((t) => t.id === template);

  return (
    <div>
      <div className="row between">
        <h2>
          网关助手 <span className="badge muted" style={{ fontSize: 11, verticalAlign: 'middle' }}>扩展功能</span>
        </h2>
        <span className="observe-hint">
          {available ? `队列：${data?.status?.queued || 0} 等待` : 'CLI 未安装'}
        </span>
      </div>
      <p className="page-hint">
        让外部 CLI agent 读一份<strong>脱敏后</strong>的网关快照（密钥已替换为 &lt;REDACTED&gt;），
        回答"哪个渠道在失败""这条路由为什么不通"这类问题。只读分析，不会修改配置。
        任务跑在临时工作区，且不开放文件写入与命令执行权限。
      </p>

      {!enabled && (
        <div className="alert err">网关助手已关闭（gateway.assistant_enabled = false）。在设置里重新打开后可用。</div>
      )}
      {!available && (
        <div className="alert err">
          未找到 <code>cmd</code> CLI。安装后重启网关：<code>npm i -g command-code</code>
        </div>
      )}
      {error && <div className="alert err">{error}</div>}

      <div className="card">
        <div className="form-grid">
          <label>任务类型</label>
          <select value={template} onChange={(e) => setTemplate(e.target.value)} disabled={!enabled || busy} style={{ maxWidth: 360 }}>
            {templates.map((t) => <option key={t.id} value={t.id}>{t.label}</option>)}
          </select>
        </div>
        {current && (
          <div className="form-grid">
            <label>说明</label>
            <span className="observe-hint">{current.description}</span>
          </div>
        )}
        <div className="form-grid">
          <label>模型</label>
          <span className="row" style={{ gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
            {models.length > 0 ? (
              <select
                value={model}
                onChange={(e) => setModel(e.target.value)}
                disabled={!enabled || busy}
                style={{ maxWidth: 360 }}
              >
                {models.map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.id}{m.free ? ' · 免费' : ''}
                  </option>
                ))}
              </select>
            ) : (
              <input
                value={model}
                onChange={(e) => setModel(e.target.value)}
                disabled={!enabled || busy}
                placeholder="模型 ID，例如 reflection/beam:free"
                style={{ maxWidth: 360 }}
              />
            )}
            <span className="observe-hint">
              {modelsLoading
                ? '读取模型列表…'
                : models.length > 0
                  ? `共 ${models.length} 个，其中 ${models.filter((m) => m.free).length} 个免费`
                  : '未取到模型列表，可直接填写模型 ID'}
            </span>
          </span>
        </div>
        <div className="row" style={{ marginTop: 12, gap: 8, alignItems: 'center' }}>
          <button className="btn" onClick={start} disabled={!enabled || !available || !template || busy}>
            {busy ? '发起中…' : '开始分析'}
          </button>
          {tasks.length > 0 && (
            <button className="btn secondary" onClick={clearAll} disabled={Boolean(running)}>清空记录</button>
          )}
          <span className="observe-hint">单次约 15–60 秒；免费模型不消耗套餐额度。</span>
        </div>
      </div>

      {running && (
        <div className="card compact">
          <div className="row between">
            <span>
              正在分析
              <span className="observe-hint">（开始于 {timeLabel(running.started_at)}）</span>
            </span>
            <button className="btn secondary" onClick={() => cancel(running.id)}>取消</button>
          </div>
        </div>
      )}

      {tasks.length > 0 && (
        <div className="card">
          <div className="row between" style={{ marginBottom: 10 }}>
            <strong>分析记录（{tasks.length}）</strong>
          </div>
          <div className="table-scroll">
            <table>
              <thead>
                <tr>
                  <th>时间</th>
                  <th>任务</th>
                  <th>模型</th>
                  <th>状态</th>
                  <th>耗时</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {tasks.map((task) => {
                  const open = expanded === task.id;
                  const dur = task.started_at && task.finished_at
                    ? `${Math.round((new Date(task.finished_at) - new Date(task.started_at)) / 1000)}s`
                    : '—';
                  return (
                    <>
                      <tr key={task.id}>
                        <td>{timeLabel(task.created_at)}</td>
                        <td>{templates.find((t) => t.id === task.template)?.label || task.template}</td>
                        <td><code style={{ fontSize: 11 }}>{task.model}</code></td>
                        <td>
                          <span className={`badge ${STATUS_BADGE[task.status] || 'muted'}`}>
                            {STATUS_LABEL[task.status] || task.status}
                          </span>
                          {task.status === 'running' && (
                            <button className="btn secondary" style={{ marginLeft: 6, padding: '2px 8px', fontSize: 12 }} onClick={() => cancel(task.id)}>取消</button>
                          )}
                        </td>
                        <td>{dur}</td>
                        <td>
                          {task.status === 'done' && (
                            <button className="btn secondary" style={{ padding: '2px 8px', fontSize: 12 }} onClick={() => setExpanded(open ? '' : task.id)}>
                              {open ? '收起' : '结果'}
                            </button>
                          )}
                        </td>
                      </tr>
                      {task.status === 'failed' && task.error && (
                        <tr key={`${task.id}-err`}>
                          <td colSpan={6} style={{ color: 'var(--err)', fontSize: 12 }}>{task.error}</td>
                        </tr>
                      )}
                      {open && task.result && (
                        <tr key={`${task.id}-res`}>
                          <td colSpan={6}>
                            <pre style={{ whiteSpace: 'pre-wrap', fontSize: 13, lineHeight: 1.6 }}>{task.result}</pre>
                            {task.usage && (
                              <div className="observe-hint">
                                input {task.usage.inputTokens?.toLocaleString()} / output {task.usage.outputTokens?.toLocaleString()} tokens
                              </div>
                            )}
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
