import fs from 'node:fs';
import path from 'node:path';
import { createApp } from './app.js';
import { ensureMgwProxy, stopMgwProxy } from './core/mgw-proxy.js';
import { DEFAULT_LOCAL_API_KEY, ROOT } from './config/loader.js';

// 先确保 Merge 反代(8788)就绪再监听 17888，避免网关起来后早期请求打在未就绪的 merge 路由上；
// 拉起失败只告警不阻塞（其他 provider 不依赖它）。
const mgwStatus = await ensureMgwProxy();
if (mgwStatus === 'started' || mgwStatus === 'reused-running') {
  console.log(`[mgw-proxy] merge proxy on 127.0.0.1:8788 (${mgwStatus === 'started' ? 'spawned' : 'reused running instance'})`);
} else {
  console.warn(`[mgw-proxy] not ensured: ${mgwStatus} (merge routes will fail until it is available on 127.0.0.1:8788)`);
}

const app = createApp();
const { host, port } = app.cfg.gateway;

// 控制台输出统一用英文：Windows PowerShell 5.1 默认代码页多为 936(GBK)，
// Node 按 UTF-8 写 stdout 会被该代码页错误解码成乱码；英文在任何代码页下都安全。
const runtimePath = path.join(ROOT, 'logs', 'gateway.runtime.json');
const runtimeTmpPath = `${runtimePath}.tmp`;
const runtime = {
  pid: process.pid,
  parent_pid: process.ppid,
  host,
  port,
  entry: path.join(ROOT, 'server', 'src', 'index.js'),
  started_at: new Date().toISOString(),
};
const writeRuntime = () => {
  fs.mkdirSync(path.dirname(runtimePath), { recursive: true });
  fs.writeFileSync(runtimeTmpPath, JSON.stringify(runtime, null, 2) + '\n', 'utf8');
  fs.renameSync(runtimeTmpPath, runtimePath);
};

const server = app.listen(port, host, () => {
  writeRuntime();
  console.log(`[local-llm-gateway] listening on http://${host}:${port}`);
  console.log(`  OpenAI Chat:      http://${host}:${port}/v1/chat/completions`);
  console.log(`  OpenAI Responses: http://${host}:${port}/v1/responses`);
  console.log(`  Anthropic:        http://${host}:${port}/v1/messages`);
  console.log(`  Admin panel:      http://${host}:${port}/`);
  const localKey = app.cfg.gateway.local_api_key;
  if (!localKey) {
    console.warn('[warn] gateway.local_api_key is empty: any process that can reach this port can call/modify config AND read every provider API key. Only use this on a trusted single-user machine.');
  } else if (localKey === DEFAULT_LOCAL_API_KEY) {
    console.warn('[warn] gateway.local_api_key is still the PUBLIC default value ("llgw-local-key-please-change"): anyone who reads the README can call/modify config AND read every provider API key. Change it in config/providers.json (gateway.local_api_key), then restart the gateway.');
  }
});

let shuttingDown = false;
async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[local-llm-gateway] shutting down (${signal})`);
  stopMgwProxy();
  const forceTimer = setTimeout(() => process.exit(1), 10000);
  forceTimer.unref?.();
  await new Promise((resolve) => server.close(() => resolve()));
  try { fs.unlinkSync(runtimePath); } catch {}
  clearTimeout(forceTimer);
  process.exit(0);
}
process.once('SIGINT', () => { void shutdown('SIGINT'); });
process.once('SIGTERM', () => { void shutdown('SIGTERM'); });
