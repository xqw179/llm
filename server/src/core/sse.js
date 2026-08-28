// SSE 帮助函数：从 fetch Response.body（Web ReadableStream，yield Uint8Array）
// 或 Node Readable 里按 "\n\n" 边界切出事件，兼容跨 chunk 的半行。
// 注意：Uint8Array.prototype.toString() 不做 utf8 解码，必须用 TextDecoder。
//
// decoder 必须每个流一个实例，绝不能提到模块级共享：decode(chunk, {stream:true})
// 会把不完整的多字节序列留在 decoder 的内部状态里等下一次调用续上，模块级单例
// 会让并发的两个流式请求抢同一份残留字节，结果是中文/emoji 随机变成 U+FFFD。
// 这种损坏发生在 JSON.parse 之前，会被 parse 层的 catch 静默吞掉，表现为
// "模型少说了几段话"且日志里毫无痕迹。
//
// buf 有上限：上游不发 "\n\n" 边界时 buf 会无限增长，一个坏掉的上游（或恶意
// 中转）不需要发任何合法数据就能把网关 OOM。超限直接抛错，让 handler 记为
// stream_interrupted 而不是把内存吃光。
const MAX_BUFFERED_BYTES = 8 * 1024 * 1024;

export async function* iterateSSE(bodyStream) {
  const decoder = new TextDecoder('utf-8');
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
    if (buf.length > MAX_BUFFERED_BYTES) {
      throw new Error(`SSE 单个事件超过 ${MAX_BUFFERED_BYTES} 字节仍未出现边界，疑似上游异常`);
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
