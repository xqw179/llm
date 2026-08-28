import { useState } from 'react';

// 通用复制按钮：点击把 text 写入系统剪贴板，短暂显示“已复制”反馈。
// disabled 用于文本为空或明显是占位符（比如“填你的 mg_ key”）的情况，
// 避免用户复制到一段没有意义的提示文字当成真实 key 使用。
export default function CopyButton({ text, disabled, title = '复制' }) {
  const [copied, setCopied] = useState(false);

  async function handleCopy(e) {
    e.stopPropagation();
    if (!text || disabled) return;
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      // 少数非安全上下文（比如非 localhost 的 http）navigator.clipboard 不可用，
      // 退化为传统的 execCommand 方案。
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      document.body.removeChild(ta);
    }
    setCopied(true);
    setTimeout(() => setCopied(false), 1200);
  }

  return (
    <button
      type="button"
      className="icon-btn copy-btn"
      title={disabled ? '无内容可复制' : title}
      onClick={handleCopy}
      disabled={disabled || !text}
    >
      {copied ? '✓' : '⧉'}
    </button>
  );
}
