import fs from 'node:fs';
import path from 'node:path';
import { createApp } from './app.js';
import { ensureMgwProxy, getMgwProxyPid, stopMgwProxy } from './core/mgw-proxy.js';
import { ensureCowAgent, getCowAgentPid, stopCowAgent } from './core/cowagent-proxy.js';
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

// CowAgent 多 Agent 编排 sidecar（9899）。与 mgw 同理：只在确实启用了
// agent 编排开关时才拉起，缺 Python / 缺依赖都不阻塞网关启动 ——
// /v1 推理入口不依赖它，观测页会显示 agent_enabled=false。
let cowAgentStatus = 'disabled';
if (app.cfg.gateway.cowagent_enabled === true) {
  // 出口指向本网关自己：agent 的每次模型调用都走同一套优先级/健康度/冷却。
  // local key 给模型出口（/v1），admin key 给观测/管理面（/api）——分开传，
  // 用户只想让 agent 调模型时可以不配 admin key，工具就只剩观测能力。
  const gatewayBaseUrl = `http://127.0.0.1:${port}/v1`;
  const cowStatus = await ensureCowAgent({
    gatewayBaseUrl,
    gatewayApiKey: app.cfg.gateway.local_api_key || '',
    gatewayAdminKey: app.cfg.gateway.admin_api_key || '',
    // 模型分组规则在网关侧设置（providers.json 的 agent_model_groups），
    // sidecar 读成自己的分组表，主对话派活时按分组挑模型。
    modelGroups: app.cfg.agent_model_groups || {},
  });
  cowAgentStatus = cowStatus;
  if (cowStatus === 'started' || cowStatus === 'reused-running') {
    console.log(`[cowagent] multi-agent console on http://127.0.0.1:9899 (${cowStatus === 'started' ? 'spawned' : 'reused running instance'})`);
  } else if (cowStatus === 'occupied-unverified') {
    throw new Error('9899 端口的进程未通过 CowAgent sidecar 身份校验，网关拒绝启动');
  } else {
    console.warn(`[cowagent] not ensured: ${cowStatus} (agent console unavailable; /v1 inference unaffected)`);
  }
}

// 控制台输出统一用英文：Windows PowerShell 5.1 默认代码页多为 936(GBK)，
// Node 按 UTF-8 写 stdout 会被该代码页错误解码成乱码；英文在任何代码页下都安全。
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
  get cowagent_pid() { return getCowAgentPid(); },
  cowagent_status: cowAgentStatus,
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
      try { stopCowAgent(); } catch {}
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
      stopCowAgent();
      clearTimeout(forceTimer);
    }
    if (closeError) process.exit(1);
    process.exit(0);
  })();
  return shutdownPromise;
}
process.once('SIGINT', () => { void shutdown('SIGINT'); });
process.once('SIGTERM', () => { void shutdown('SIGTERM'); });
