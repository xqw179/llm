import { useState } from 'react';
import Icon from '../Icon.jsx';
import { formatCost, formatTokens } from '../../tokenUsage.js';
import { fmtLogTime } from '../../timeFmt.js';
import { distribution, series, topModels } from './dashboard.js';
import './dashboard.css';

const number = n => n.toLocaleString('zh-CN');
const dateLabel = d => d.date.slice(5).replace('-', '/');

function Trend({ points, metric }) {
  const [selected, select] = useState(null);
  const max = Math.max(...points.map(d => d[metric]));
  if (!max) return <div className="dash-empty">所选时段暂无数据</div>;
  const unit = 10 ** Math.max(0, Math.floor(Math.log10(max / 4)));
  const ceiling = Math.ceil(max / (4 * unit)) * 4 * unit;
  const x = i => i / (points.length - 1) * 100;
  const y = d => 100 - d[metric] / ceiling * 100;
  const ticks = Array.from({ length: 7 }, (_, n) => Math.round(n * (points.length - 1) / 6));
  const line = points.map((d,i) => x(i) + ',' + y(d)).join(' ');
  return <div className="trend">
    {[0,1,2,3,4].map(n => <div className="gridline" key={n} style={{bottom:n*25+'%'}}><span>{formatTokens(n*ceiling/4)}</span></div>)}
    <svg viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
      <defs><linearGradient id="trend-fill" x2="0" y2="1">
        <stop stopColor="#997aff" stopOpacity=".42"/><stop offset="1" stopColor="#997aff" stopOpacity=".02"/>
      </linearGradient></defs>
      <polygon points={'0,100 '+line+' 100,100'} fill="url(#trend-fill)" />
      <polyline points={line} fill="none" stroke="#b197ff" strokeWidth="2.5" strokeLinejoin="round" vectorEffect="non-scaling-stroke" />
    </svg>
    {points.map((d,i) => {
      const tick = ticks.indexOf(i);
      const label = dateLabel(d) + ' · ' + number(d[metric]) + (metric === 'calls' ? ' 次' : ' Token');
      return <button key={d.date} aria-label={label} className="trend-point"
        style={{left:x(i)+'%', width:100/(points.length-1)+'%', '--top':y(d)+'%'}}
        onFocus={() => select(i)} onBlur={() => select(null)}
        onPointerEnter={() => select(i)} onPointerLeave={() => select(null)} onClick={() => select(i)}>
        <i />
        {selected === i && <b role="tooltip" style={{transform:'translateX(-'+x(i)+'%)'}}>{label}</b>}
        {tick >= 0 && <span className={tick % 2 ? "minor-tick" : undefined}>{dateLabel(d)}</span>}
      </button>;
    })}
  </div>;
}

function Health({ data, health }) {
  const buckets = distribution(data, health);
  const total = data.provider_status.length;
  const colors = ['#53d6b1','#ffad65','#8996b7','#434b62'];
  let offset = 0;
  const stops = buckets.map((n,i) => {
    const start = offset;
    offset += 100*n/total;
    return colors[i]+' '+start+'% '+offset+'%';
  });
  return <div className="health-chart">
    <div className="health-ring" style={{background:'conic-gradient('+stops.join(',')+')'}}>
      <div><strong>{total}</strong>上游总数</div>
    </div>
    <div>{['已验证可用','冷却中','待验证','已停用'].map((v,i) =>
      <div className="health-key" key={v}><i style={{background:colors[i]}}/>{v}<b>{buckets[i]}</b></div>)}</div>
  </div>;
}

export default function Dashboard({ data, metrics, loading, refresh, error, children }) {
  const [metric, setMetric] = useState('calls');
  const [span, setSpan] = useState(7);
  const { usage, logs, health, at } = metrics;
  const points = series(usage?.days || [], at || Date.now(), span);
  const sum = key => points.reduce((n,d) => n + d[key], 0);
  const ranked = topModels(usage?.groups || []);
  const totalCalls = usage?.groups?.reduce((n, g) => n + g.calls, 0) || 0;
  const completed = logs?.filter(r => r.final_status != null) || [];
  const successes = completed.filter(r => r.final_status < 400).length;
  const counts = data.counts;
  const period = '近 ' + span + ' 天';
  const stats = [
    ['调用量', usage && number(sum('calls')), period, 'observe'],
    ['请求成功率', completed.length ? (100*successes/completed.length).toFixed(1)+'%' : null, completed.length ? '最近 '+completed.length+' 条完成记录' : logs ? '暂无完成记录' : '日志不可用', 'success'],
    ['可用模型', counts.healthy_models, '已注册 '+(counts.registered_models ?? '—')+' 个', 'layers'],
    ['Token 用量', usage && formatTokens(sum('tokens')), period, 'agent2api'],
    ['预估费用', usage && formatCost(sum('cost')), period+' · 账本 USD', 'coin'],
  ];
  return <div className="dashboard">
    <header className="row between">
      <div className="row"><h2>首页总览</h2>
        {at && !error && <small className="dash-timestamp">{new Date(at).toLocaleTimeString('zh-CN')} 更新</small>}
      </div>
      <div className="row">
        <div className="dash-period">{[7,14,30].map(n =>
          <button key={n} aria-pressed={span===n} onClick={() => setSpan(n)}>近{n}天</button>)}</div>
        <button className="btn secondary dash-refresh" aria-label="刷新" disabled={loading} onClick={refresh}><Icon name="refresh" /></button>
      </div>
    </header>
    {error && <div className="alert err">无法加载总览：{error}。<a href="#settings">检查管理面板 Key</a></div>}
    {!error && at && (!usage || !logs || !health) && <p role="alert">部分数据暂时不可用，请稍后刷新。</p>}
    <section className="dash-metrics" aria-busy={loading}>{stats.map(([label,value,hint,icon]) =>
      <div key={label}><div className="row between">{label}<Icon name={icon}/></div>
        {loading && !at ? <div className="skeleton-row" /> : <strong>{value ?? '—'}</strong>}
        <small>{hint}</small></div>)}</section>
    <div className="dash-panels">
      <section>
        <div className="trend-head row between">
          <h3>用量趋势 <small>每日 · UTC{usage?.period_estimated ? ' · 含估算' : ''}</small></h3>
          <div className="dash-period" role="group" aria-label="趋势指标">
            {Object.entries({ calls: '调用次数', tokens: 'Token' }).map(([key, label]) =>
              <button key={key} aria-pressed={key === metric} onClick={() => setMetric(key)}>{label}</button>)}
          </div>
        </div>
        {usage ? <Trend key={span + metric} points={points} metric={metric}/> :
          <div className="dash-empty">{loading ? '正在读取用量…' : '暂无用量数据'}</div>}
      </section>
      <section><h3>模型调用排行 <small>累计次数 · 占比</small></h3>
        {ranked.length ? ranked.map(([model,n]) => <div className="dash-rank" key={model}>
          <div><span title={model}>{model}</span><b>{number(n)} <small>{(100 * n / totalCalls).toFixed(1)}%</small></b></div>
          <div><i style={{width:n/totalCalls*100+'%'}}/></div></div>) : <div className="dash-empty">暂无模型调用记录</div>}
      </section>
    </div>
    {children}
    <div className="dash-panels">
      <section><h3>最近请求 <a href="#observe">查看观测 →</a></h3>
        {logs?.length ? <div className="dash-table"><table>
          <thead><tr><th>时间</th><th>模型</th><th>上游</th><th>状态</th><th className="num">耗时</th></tr></thead>
          <tbody>{logs.slice(0,5).map((r,i) => <tr key={i}>
            <td>{fmtLogTime(r.at)}</td><td title={r.model}>{r.model || '—'}</td><td title={r.provider_id}>{r.provider_id || '—'}</td>
            <td><span className={'badge '+(r.final_status == null ? 'muted' : r.final_status < 400 ? 'ok' : 'err')}>{r.final_status ?? '—'}</span></td>
            <td className="num">{r.duration_ms == null ? '—' : number(r.duration_ms)+' ms'}</td>
          </tr>)}</tbody></table></div> : <div className="dash-empty">暂无请求记录</div>}
      </section>
      <section><h3>上游健康分布 <a href="#providers">管理上游 →</a></h3>
        {health && data.provider_status?.length ? <Health data={data} health={health}/> : <div className="dash-empty">暂无上游健康数据</div>}
      </section>
    </div>
  </div>;
}
