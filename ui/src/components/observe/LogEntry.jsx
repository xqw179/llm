import { goTest } from '../../nav.js';
import { fmtLogTime } from '../../timeFmt.js';
import { formatTokens } from '../../tokenUsage.js';
import CopyButton from '../CopyButton.jsx';

// 单条请求日志行：状态徽章 + 模型/路由/客户端标签 + 首帧与 failover 时间线。
// expanded 时展示关键字段表格、复制 JSON 与「去测试控制台复现」入口，
// 原始 JSON 折叠在 <details> 里。
export default function LogEntry({ log, expanded, onToggle }) {
  function statusBadge(status) {
    if (!status) return <span className="badge muted">-</span>;
    if (status < 300) return <span className="badge ok">{status}</span>;
    if (status < 500) return <span className="badge warn">{status}</span>;
    return <span className="badge err">{status}</span>;
  }
  // first_chunk_ms 只在流式打点后才存在；null 保持隐藏，避免旧记录堆里出现误导性空白。
  const ttftMs = typeof log.first_chunk_ms === 'number' && log.first_chunk_ms >= 0 ? log.first_chunk_ms : null;
  // attempts 是故障转移的完整轨迹：首段 = 首个失败的 provider。1 次尝试说明当下游着
  // 首个 provider 就直接成功；N>1 才是真正的 failover。把次数和耗时标在行尾，
  // 用户能一眼看出「这次等了 X 秒是因为切了两次 provider」而不是单次慢。
  const attempts = Array.isArray(log.attempts) ? log.attempts : [];
  const failover = attempts.length > 1 ? { count: attempts.length, wasted_ms: attempts.reduce((s, a) => s + (a.duration_ms || 0), 0) } : null;
  return (
    <div className="log-entry">
      <div className="row between" style={{ cursor: 'pointer' }} onClick={onToggle}>
        <span>
          {statusBadge(log.final_status)}{' '}
          <strong>{log.model}</strong>{' '}
          <span className="meta">via {log.client_kind}</span>{' '}
          {log.provider_id && <span className="meta">→ {log.provider_id}</span>}
          {/* 上游因 max_tokens 截断是"成功但内容不完整"，行首亮出避免被当成正常成功 */}
          {log.truncated && (
            <span className="badge warn" title={`输出被 max_tokens 截断（finish_reason=${log.finish_reason || 'length'}），回复不完整；可检查 max_tokens/网关 default_max_tokens 配置`}>已截断</span>
          )}
          {failover && (
            <span className="badge warn" title={`经历 ${failover.count} 次 provider 尝试，失败尝试共耗时 ${(failover.wasted_ms / 1000).toFixed(1)}s`}>
              failover×{failover.count}
            </span>
          )}
          {log.client_agent && log.client_agent !== 'unknown' && (
            <span className="badge muted" title="下游客户端类型（按 User-Agent 识别）">{log.client_agent}</span>
          )}
          {log.stream && <span className="badge muted">stream</span>}
          {typeof log.cost === 'number' && <span className="badge muted">${log.cost.toFixed(6)}</span>}
          {/* 缓存命中量是判断提示缓存有没有真的生效的唯一信号，直接摆在行首 */}
          {log.cache_read_tokens > 0 && (
            <span className="badge muted" title="命中提示缓存的输入 token">缓存命中 {log.cache_read_tokens}</span>
          )}
          {log.cache_write_tokens > 0 && (
            <span className="badge muted" title="写入提示缓存的输入 token">缓存写入 {log.cache_write_tokens}</span>
          )}
        </span>
        <span className="meta">
          {ttftMs !== null && (
            <span title="首帧到达时刻（从发起到上游回首个 SSE 事件），用于区分 prefill 与解码">首帧 {ttftMs}ms · </span>
          )}
          {fmtLogTime(log.at)} · {log.duration_ms}ms
        </span>
      </div>
      {/* failover 时把 attempts 时间轴直接展开，不用点开也看到每段浪费多久 */}
      {failover && !expanded && (
        <div className="meta" style={{ marginTop: 4, fontSize: 12, color: 'var(--muted)' }}>
          {attempts.map((a, i) => (
            <span key={i} style={{ marginRight: 10, color: a.status >= 400 ? 'var(--warn)' : 'var(--ok)' }}>
              {a.provider_id} {a.status || '-'} {(a.duration_ms / 1000).toFixed(1)}s
            </span>
          ))}
          <span>→ 总耗时 {(log.duration_ms / 1000).toFixed(1)}s</span>
        </div>
      )}
      {expanded && (
        <div>
          <div className="log-detail-grid">
            {[
              ['模型', log.model],
              ['Provider', log.provider_id],
              ['客户端', [log.client_kind, log.client_agent && log.client_agent !== 'unknown' ? log.client_agent : null].filter(Boolean).join(' · ')],
              ['状态', log.final_status ?? '-'],
              ['总耗时', log.duration_ms != null ? `${log.duration_ms} ms` : null],
              ['首帧 TTFT', ttftMs !== null ? `${ttftMs} ms` : null],
              ['输入 tokens', typeof log.input_tokens === 'number' ? formatTokens(log.input_tokens) : null],
              ['输出 tokens', typeof log.output_tokens === 'number' ? formatTokens(log.output_tokens) : null],
              ['缓存命中/写入', (log.cache_read_tokens > 0 || log.cache_write_tokens > 0)
                ? `${formatTokens(log.cache_read_tokens || 0)} / ${formatTokens(log.cache_write_tokens || 0)}`
                : null],
              ['成本', typeof log.cost === 'number' ? `$${log.cost.toFixed(6)}` : null],
              ['finish_reason', log.finish_reason],
              ['请求时间', log.at ? new Date(log.at).toLocaleString() : null],
              ['seq', log.seq],
            ].filter(([, v]) => v != null && v !== '').map(([k, v]) => (
              <span className="kv" key={k}><b>{k}</b><span>{v}</span></span>
            ))}
          </div>
          <div className="row" style={{ margin: '6px 0' }}>
            {log.model && (
              <button className="btn secondary" onClick={() => goTest(log.model)}>
                去测试控制台复现（{log.model}{log.provider_id ? ` → ${log.provider_id}` : ''}）
              </button>
            )}
            <CopyButton text={JSON.stringify(log, null, 2)} title="复制原始 JSON" />
          </div>
          <details className="log-raw-json">
            <summary>原始 JSON</summary>
            <pre>{JSON.stringify(log, null, 2)}</pre>
          </details>
        </div>
      )}
    </div>
  );
}
