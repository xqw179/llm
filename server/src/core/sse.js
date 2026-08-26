const decoder = new TextDecoder('utf-8');

// SSE 帮助函数：从 fetch Response.body（Web ReadableStream，yield Uint8Array）
// 或 Node Readable 里按 "\n\n" 边界切出事件，兼容跨 chunk 的半行。
// 注意：Uint8Array.prototype.toString() 不做 utf8 解码，必须用 TextDecoder。
export async function* iterateSSE(bodyStream) {
  let buf = '';
  for await (const chunk of bodyStream) {
    if (typeof chunk === 'string') buf += chunk;
    else buf += decoder.decode(chunk, { stream: true });
    let idx;
    while ((idx = indexOfEventBoundary(buf)) !== -1) {
      const raw = buf.slice(0, idx.pos);
      buf = buf.slice(idx.pos + idx.len);
      const data = extractData(raw);
      if (data != null) yield data;
    }
  }
  if (buf.trim()) {
    const data = extractData(buf);
    if (data != null) yield data;
  }
}

function indexOfEventBoundary(buf) {
  const i1 = buf.indexOf('\n\n');
  const i2 = buf.indexOf('\r\n\r\n');
  if (i1 === -1 && i2 === -1) return -1;
  if (i2 !== -1 && (i1 === -1 || i2 < i1)) return { pos: i2, len: 4 };
  return { pos: i1, len: 2 };
}

function extractData(rawEvent) {
  const lines = rawEvent.split(/\r?\n/);
  const dataLines = lines.filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trimStart());
  if (dataLines.length === 0) return null;
  return dataLines.join('\n');
}

export function sseFrame(dataStr) {
  return `data: ${dataStr}\n\n`;
}

export function sseDone() {
  return 'data: [DONE]\n\n';
}
