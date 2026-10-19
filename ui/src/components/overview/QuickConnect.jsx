import { useState } from 'react';
import CopyButton from '../CopyButton.jsx';

// 首页「快速接入」：三种协议的 Base URL + 推理 API Key，一键复制。
// local_api_key 由 /api/config/gateway 明文返回——能进管理面板的请求
// 本就用这个 key 鉴权过，没必要再让用户手动填一次同一个值。
// 环境变量形态（${VAR}）返回的是引用名，不解析，提示用户去环境变量里看。
export default function QuickConnect({ gateway }) {
  // 默认掩码：这张卡经常出现在截图/录屏里，而 key 就是本机推理凭据。
  // 掩码只隐藏显示，复制按钮拿到的仍是真值。
  const [revealed, setRevealed] = useState(false);
  const apiKey = gateway?.local_api_key || '';
  const isEnv = gateway?.local_api_key_is_env;
  const isDefault = gateway?.local_api_key_is_default;
  // local_api_key 为空说明网关根本没启用本地 key（loopback 单机模式），
  // 此时显示占位提示反而误导，禁用复制。
  const hasKey = !!apiKey;

  const base = gateway ? `${location.protocol}//${location.host}` : '';
  const endpoints = gateway ? [
    { label: 'OpenAI Chat', path: '/v1/chat/completions' },
    { label: 'OpenAI Responses', path: '/v1/responses' },
    { label: 'Anthropic Messages', path: '/v1/messages' },
  ] : [];

  return (
    <div className="card compact overview-card">
      <div className="row between overview-control-row">
        <div>
          <strong>快速接入</strong>
          <div className="observe-hint">复制 Base URL 和 API Key 到你的客户端，三个协议共享同一个 key。</div>
        </div>
      </div>
      <div className="connect-list">
        {endpoints.map((ep) => (
          <div className="connect-row" key={ep.path}>
            <span className="connect-protocol">{ep.label}</span>
            <code className="connect-url">{base}{ep.path}</code>
            <CopyButton text={`${base}${ep.path}`} title={`复制 ${ep.label} Base URL`} />
          </div>
        ))}
        <div className="connect-row">
          <span className="connect-protocol">API Key</span>
          <code className="connect-key full">
            {!hasKey ? '未设置（回环监听，推理不需要 key）' : (revealed || isEnv ? apiKey : maskKey(apiKey))}
          </code>
          {hasKey && !isEnv && (
            <button
              type="button"
              className="btn secondary connect-reveal"
              aria-label={revealed ? '隐藏 API Key' : '显示 API Key'}
              title={revealed ? '隐藏' : '显示'}
              onClick={() => setRevealed((v) => !v)}
            >
              {revealed ? '隐藏' : '显示'}
            </button>
          )}
          <CopyButton text={apiKey} title="复制 API Key" disabled={!hasKey} />
        </div>
      </div>
      {isEnv && (
        <div className="observe-hint" style={{ marginTop: 6 }}>
          推理 key 由环境变量提供（{apiKey}），实际值不在配置文件里，去对应环境变量查看。
        </div>
      )}
      {!hasKey && !isEnv && (
        <div className="observe-hint" style={{ marginTop: 6 }}>
          网关在回环地址监听且未配置 local_api_key：本机进程可直接调用推理接口。
          要对外暴露请在「设置」页配置 local_api_key。
        </div>
      )}
      {isDefault && hasKey && (
        <div className="observe-hint" style={{ marginTop: 6 }}>
          网关使用公开的默认 key，单机自用无妨；要对外暴露请在「设置」页改 local_api_key。
        </div>
      )}
    </div>
  );
}

// 只露头尾各 4 位：足够确认"是不是这把"，又不至于一眼被抄走。
function maskKey(key) {
  const value = String(key || '');
  if (value.length <= 10) return '••••••';
  return `${value.slice(0, 4)}••••••${value.slice(-4)}`;
}
