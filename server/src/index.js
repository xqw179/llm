import fs from 'node:fs';
import path from 'node:path';
import { createApp } from './app.js';
import { ensureMgwProxy, getMgwProxyPid, stopMgwProxy } from './core/mgw-proxy.js';
import { DEFAULT_ADMIN_API_KEY, DEFAULT_LOCAL_API_KEY, ROOT } from './config/loader.js';
import { gatewayExposureError } from './middleware/auth.js';

const app = createApp();
const { host, port } = app.cfg.gateway;

// 非回环监听会把接口暴露到局域网/公网。公开默认推理 key 必须拒绝启动；管理
// key 缺失时 /api 会失败关闭，若配置了公开默认值或与推理 key 相同则同样拒绝。
const localKey = app.cfg.gateway.local_api_key;
const adminKey = app.cfg.gateway.admin_api_key;
const exposureError = gatewayExposureError(app.cfg.gateway);
if (exposureError) throw new Error(`拒绝在非回环地址启动：${exposureError}`);

// 仅当启用的 provider 确实指向本机 8788 时才启动 Merge sidecar。身份校验失败
// 时拒绝继续，避免把上游凭据发给占用该端口的未知进程。
function usesManagedMgwProxy(provider) {
  if (provider.enabled === false) return false;
  try {
    const url = new URL(provider.base_url);
    return ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) && url.port === '8788';
  } catch {
    return false;
  }
}

const needsMgwProxy = app.cfg.providers.some(usesManagedMgwProxy);
if (needsMgwProxy) {
  const mgwStatus = await ensureMgwProxy();
  if (mgwStatus === 'started' || mgwStatus === 'reused-running') {
    console.log(`[mgw-proxy] merge proxy on 127.0.0.1:8788 (${mgwStatus === 'started' ? 'spawned' : 'reused running instance'})`);
  } else if (mgwStatus === 'occupied-unverified') {
    throw new Error('8788 端口的进程未通过 Merge sidecar 身份校验，网关拒绝启动');
  } else {
    console.warn(`[mgw-proxy] not ensured: ${mgwStatus} (providers using 127.0.0.1:8788 will fail)`);
  }
}

// CowAgent 多 Agent 编排 sidecar 已移除：它引入 700+ 个 Python 文件和整套
// Python 依赖，只为在网关里再养一个 agent 框架。需要编排时应在网关外面跑，
// 通过 /v1 复用这里的选择、冷却与用量统计。

const runtimePath = path.join(ROOT, 'logs', 'gateway.runtime.json');
const runtimeTmpPath = `${runtimePath}.tmp`;
// sidecar 的 pid 用 getter：自愈重拉会换子进程，静态快照会让停止脚本按旧 pid
// 去杀，留下真正的孤儿监听端口。
const runtime = {
  pid: process.pid,
  parent_pid: process.ppid,
  // The lifecycle scripts can match this non-secret instance id against
  // /api/ping even when Windows denies process command-line inspection.
  boot_id: app.logs.bootId,
  get mgw_pid() { return getMgwProxyPid(); },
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
  // sidecar 自愈重拉会换子进程，只在启动时写一次清单会让停止脚本按旧 pid 去杀、
  // 留下真正的孤儿监听端口。低频刷新把 pid 补齐；unref 不拖住进程退出。
  const runtimeRefresh = setInterval(writeRuntime, 5000);
  runtimeRefresh.unref?.();
  console.log(`[local-llm-gateway] listening on http://${host}:${port}`);
  console.log(`  OpenAI Chat:      http://${host}:${port}/v1/chat/completions`);
  console.log(`  OpenAI Responses: http://${host}:${port}/v1/responses`);
  console.log(`  Anthropic:        http://${host}:${port}/v1/messages`);
  console.log(`  Admin panel:      http://${host}:${port}/`);
  if (!localKey) {
    console.warn('[warn] gateway.local_api_key is empty: any local process can call inference APIs.');
  } else if (localKey === DEFAULT_LOCAL_API_KEY) {
    console.warn('[warn] gateway.local_api_key is still the PUBLIC default value; change it in config/providers.json.');
  }
  if (!adminKey) {
    console.warn('[warn] gateway.admin_api_key is empty: /api falls back to local_api_key only on loopback; configure a separate admin key.');
  } else if (adminKey === DEFAULT_ADMIN_API_KEY) {
    console.warn('[warn] gateway.admin_api_key is still the PUBLIC default value; change it in config/providers.json.');
  } else if (adminKey === localKey) {
    console.warn('[warn] gateway.admin_api_key equals local_api_key; use distinct credentials to isolate management privileges.');
  }
});

let shutdownPromise = null;
async function shutdown(signal) {
  if (shutdownPromise) return shutdownPromise;
  shutdownPromise = (async () => {
    console.log(`[local-llm-gateway] shutting down (${signal})`);
    // server.close() 先停止接收新连接，并等待当前请求完成；空闲 keep-alive
    // 连接不应拖住退出，但不能调用 closeAllConnections() 破坏存量请求。
    const forceTimer = setTimeout(() => {
      // process.exit() 不会等待 finally；强退前逐项 best-effort 清理，避免
      // UsageLedger 尚未落盘、sidecar 孤儿和陈旧 runtime 文件残留。
      try { app.ledger.flush(); } catch {}
      try { app.health?.flush(); } catch {}
      try { app.catalogScheduler?.stop(); } catch {}
      try { stopMgwProxy(); } catch {}
      try { fs.unlinkSync(runtimePath); } catch {}
      try { fs.unlinkSync(runtimeTmpPath); } catch {}
      process.exit(1);
    }, 10000);
    forceTimer.unref?.();
    let closeError = null;
    try {
      // 停止后续目录扫描调度；正在执行的扫描仍可随当前请求自然结束。
      app.catalogScheduler?.stop();
      await new Promise((resolve) => {
        server.close((err) => {
          closeError = err || null;
          resolve();
        });
        server.closeIdleConnections?.();
      });

      // UsageLedger 默认延迟 2 秒写盘；优雅退出必须在进程结束前同步刷完。
      app.ledger.flush();
      try { app.health?.flush(); } catch {}
      try { fs.unlinkSync(runtimePath); } catch {}
    } catch (err) {
      closeError = closeError || err;
      console.error('[local-llm-gateway] shutdown error', err);
    } finally {
      // sidecar 最后停止，确保正在 drain 的 Merge 请求不会被提前掐断。
      stopMgwProxy();
      clearTimeout(forceTimer);
    }
    if (closeError) process.exit(1);
    process.exit(0);
  })();
  return shutdownPromise;
}
process.once('SIGINT', () => { void shutdown('SIGINT'); });
process.once('SIGTERM', () => { void shutdown('SIGTERM'); });
