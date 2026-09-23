import { useState } from 'react';
import { api } from '../../api.js';
import { toast } from '../../toast.jsx';
import CopyButton from '../CopyButton.jsx';

// 首页「快速接入」：三种协议的 Base URL + 推理 API Key，一键复制。
// 推理 key 不存在服务端返回的掩码里，用户在面板里填一次存 localStorage，
// 之后复制的就是完整值。清空回到掩码态。
const INFER_KEY_STORAGE = 'llgw_infer_api_key';

export default function QuickConnect({ gateway }) {
  const [storedKey, setStoredKey] = useState(() => localStorage.getItem(INFER_KEY_STORAGE) || '');
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState('');

  // local_api_key 为空说明网关根本没启用本地 key（单机模式），此时
  // 复制给用户一段占位提示反而误导，禁用复制。
  const masked = gateway?.local_api_key || '';
  const isDefault = gateway?.local_api_key_is_default;
  const fullKey = storedKey || masked;
  const showKey = fullKey || (isDefault ? '未设置（推理不需要 key）' : '—');

  const base = gateway ? `${location.protocol}//${location.host}` : '';
  const endpoints = gateway ? [
    { label: 'OpenAI Chat', path: '/v1/chat/completions' },
    { label: 'OpenAI Responses', path: '/v1/responses' },
    { label: 'Anthropic Messages', path: '/v1/messages' },
  ] : [];

  function saveKey() {
    const value = draft.trim();
    if (value) {
      localStorage.setItem(INFER_KEY_STORAGE, value);
      setStoredKey(value);
      toast.ok('已保存，之后复制的是完整 key');
    } else {
      localStorage.removeItem(INFER_KEY_STORAGE);
      setStoredKey('');
      toast.ok('已清除，复制回退到掩码值');
    }
    setEditing(false);
    setDraft('');
  }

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
          {editing ? (
            <span className="row connect-key-edit">
              <input
                type="password"
                placeholder="粘贴完整的推理 key（local_api_key）"
                value={draft}
                onChange={(e) => setDraft(e.target.value)}
                onKeyDown={(e) => { if (e.key === 'Enter') saveKey(); if (e.key === 'Escape') { setEditing(false); setDraft(''); } }}
                style={{ flex: 1, minWidth: 0 }}
              />
              <button className="btn secondary" type="button" onClick={saveKey}>保存</button>
              <button className="btn secondary" type="button" onClick={() => { setEditing(false); setDraft(''); }}>取消</button>
            </span>
          ) : (
            <>
              <code className={`connect-key${storedKey ? ' full' : ''}`}>
                {storedKey ? '••••••••（已保存完整值）' : (showKey || '—')}
              </code>
              <CopyButton text={fullKey} title="复制 API Key" disabled={!fullKey} />
              <button
                className="btn secondary connect-key-edit-btn"
                type="button"
                onClick={() => { setDraft(storedKey); setEditing(true); }}
              >
                {storedKey ? '更新' : '填入完整 key'}
              </button>
              {storedKey && (
                <button
                  className="btn secondary connect-key-edit-btn"
                  type="button"
                  onClick={saveKey}
                  title="清除本地保存的完整 key，复制回退到掩码值"
                >
                  清除
                </button>
              )}
            </>
          )}
        </div>
      </div>
      {isDefault && (
        <div className="observe-hint" style={{ marginTop: 6 }}>
          网关使用默认 key（{masked || 'llgw-local-key-please-change'}）。单机自用可直接复制；要对外暴露请在「设置」页改 local_api_key。
        </div>
      )}
    </div>
  );
}
