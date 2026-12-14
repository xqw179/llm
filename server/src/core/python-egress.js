// Python 出站出口守护（默认 8788）。
//
// 有些上游用 Node 的 fetch 走不通，但 Python 的 http.client 能走（TLS 指纹、
// 代理实现、SSE 读取行为都不同）。这类 provider 在配置里标 `egress: "python"`，
// 网关就把它的请求交给这个 sidecar 代发。sidecar 自己不绑定任何上游：目标
// origin 由每个请求的头指定，因此一套进程能服务多个 provider。
//
// 这层 Python 无法融进 Node 本体，所以以子进程形态拉起与复用。身份靠每进程
// 随机 token 校验：8788 上的监听者必须答得上 token 才算"我们的出口"，否则网关
// 拒绝把带真实 key 的请求交给它。
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { ROOT } from '../config/loader.js';

// 默认 8788。端口覆盖只给测试用（同一台机器上跑集成测试时避开正在运行的
// 网关）；生产不设这个变量，生命周期脚本也按 8788 找进程。
export const EGRESS_PORT = Number(process.env.LOCAL_LLM_GATEWAY_EGRESS_PORT) || 8788;
const EGRESS_SCRIPT = path.join(ROOT, 'vendor', 'python_egress.py');
const EGRESS_LOG = path.join(ROOT, 'logs', 'python-egress.out.log');
const CONFIG_FILE = path.join(ROOT, 'config', 'providers.json');
const PING_PATH = '/__python_egress_ping';
const PING_BODY = 'python-egress-ok';
export const EGRESS_AUTH_HEADER = 'X-Local-LLM-Gateway-Egress-Token';
export const EGRESS_TARGET_HEADER = 'X-Local-LLM-Gateway-Egress-Upstream';
const EGRESS_AUTH_ENV = 'LOCAL_LLM_GATEWAY_EGRESS_TOKEN';
const EGRESS_PROXY_ENV = 'LOCAL_LLM_GATEWAY_EGRESS_PROXY';
// Per gateway-process secret. It is passed only to the child environment and
// sent over loopback; never include it in logs or error messages.
const EGRESS_AUTH_TOKEN = crypto.randomBytes(32).toString('hex');

// Python 定位顺序：环境变量覆盖 > PATH 上的解释器（spawn 自行做 PATH 解析）>
// 旧的绝对路径安装位置（兼容既有机器）。裸名字 spawn 失败(ENOENT)时自动尝试下一个,
// 不再把某台机器的安装路径硬编码成唯一选项。
const PYTHON_CANDIDATES = [
  process.env.LOCAL_LLM_GATEWAY_PYTHON,
  'pythonw', 'python', 'python3',
  'D:\\Python312\\pythonw.exe', 'D:\\Python312\\python.exe',
].filter(Boolean);

/** provider 是否要走 Python 出口。只有显式 egress="python" 才算。 */
export function usesPythonEgress(provider) {
  return provider?.egress === 'python';
}

export function buildEgressChildEnv(parentEnv = process.env, token = EGRESS_AUTH_TOKEN, cfgProxy = '') {  const env = { ...parentEnv, [EGRESS_AUTH_ENV]: token };
  const proxy = parentEnv[EGRESS_PROXY_ENV]?.trim() || String(cfgProxy ?? '').trim();
  if (!proxy) return env;

  // 分流模式只让 sidecar 访问远程上游时走代理；回环地址始终直连。
  env.HTTP_PROXY = proxy;
  env.HTTPS_PROXY = proxy;
  env.NO_PROXY = '127.0.0.1,localhost,::1';
  env.http_proxy = proxy;
  env.https_proxy = proxy;
  env.no_proxy = env.NO_PROXY;
  return env;
}

/** 构造交给 sidecar 的请求头：目标 origin + 每进程 token。 */
export function buildEgressHeaders(targetOrigin, token = EGRESS_AUTH_TOKEN) {
  return {
    [EGRESS_AUTH_HEADER]: token,
    [EGRESS_TARGET_HEADER]: targetOrigin,
  };
}

/**
 * 把一次上游请求改道到 Python 出口。
 *
 * 入参就是原本要打给上游的 URL 与 header；返回真正要 fetch 的地址与合并后的
 * header。目标 origin 取自 provider.base_url，路径与 query 原样保留——sidecar
 * 只替换出站那一跳，URL 语义、鉴权头、请求体都不变。
 *
 * provider 没标 egress=python 时原样返回，调用方不需要分支。
 */
export function egressRequest(provider, url, headers) {
  if (!usesPythonEgress(provider)) return { url, headers };
  let origin;
  try {
    origin = new URL(provider.base_url).origin;
  } catch {
    return { url, headers };
  }
  return {
    url: `http://127.0.0.1:${EGRESS_PORT}${new URL(url).pathname}${new URL(url).search}`,
    headers: { ...headers, ...buildEgressHeaders(origin) },
  };
}

// sidecar 每次拉起时从磁盘读一次配置的 egress 代理（UI 可改），
// 环境变量缺位时作为注入来源。这里刻意绕过 loadConfig()：它缺文件时会
// 复制 example 配置，spawn 路径上引入这种副作用与全量校验得不偿失；
// 只读需要的字段，解析失败按无配置处理，环境变量路径不受影响。
function readConfiguredEgressProxy() {
  try {
    const raw = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
    return typeof raw?.gateway?.egress_proxy === 'string' ? raw.gateway.egress_proxy : '';
  } catch {
    return '';
  }
}

export function isPortListening(port, timeoutMs = 1500) {
  return new Promise((resolve) => {
    const sock = net.connect({ host: '127.0.0.1', port });
    sock.once('connect', () => { sock.destroy(); resolve(true); });
    sock.once('error', () => resolve(false));
    sock.setTimeout(timeoutMs, () => { sock.destroy(); resolve(false); });
  });
}

// 校验 8788 的监听者身份。只打本地回环,超时极短,失败只意味着"无法确认"。
async function egressPingOk() {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 1500);
  try {
    const res = await fetch(`http://127.0.0.1:${EGRESS_PORT}${PING_PATH}`, {
      signal: controller.signal,
      headers: { [EGRESS_AUTH_HEADER]: EGRESS_AUTH_TOKEN },
    });
    if (!res.ok) return false;
    return (await res.text()) === PING_BODY;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

// ---- 子进程自愈：中途退出后自动重拉,不再等下次网关重启 ----

let activeChild = null;
let activeChildOwned = false;
let respawnTimer = null;
let respawnAttempts = 0;
let shuttingDown = false;
const RESPAWN_DELAY_MS = 5000;
const MAX_RESPAWNS = 3;

function scheduleRespawn() {
  if (shuttingDown || !activeChildOwned) return;
  if (respawnTimer) return;
  if (respawnAttempts >= MAX_RESPAWNS) {
    console.warn(`[python-egress] 已连续 ${respawnAttempts} 次自动重启未成功,放弃(下次网关重启再试);标了 egress=python 的路由将持续失败`);
    return;
  }
  respawnAttempts += 1;
  respawnTimer = setTimeout(async () => {
    respawnTimer = null;
    if (activeChild) return;                  // 别的路径已经拉起了新实例
    if (await isPortListening(EGRESS_PORT)) return; // 端口被(可能是用户手动拉起的)实例顶上
    const status = await ensurePythonEgress();
    console.warn(`[python-egress] auto-respawn: ${status}`);
  }, RESPAWN_DELAY_MS);
}

// 逐个尝试候选解释器：绝对路径先查存在性,裸名字直接 spawn 交给 PATH 解析,
// ENOENT 时换下一个。全部失败返回 null。
async function spawnFirstAvailablePython(logFd, cfgProxy = '') {
  for (const exe of PYTHON_CANDIDATES) {
    if (path.isAbsolute(exe) && !fs.existsSync(exe)) continue;
    const child = spawn(exe, [EGRESS_SCRIPT, String(EGRESS_PORT)], {
      stdio: ['ignore', logFd, logFd],
      windowsHide: true,
      env: buildEgressChildEnv(process.env, EGRESS_AUTH_TOKEN, cfgProxy),
    });
    const failure = await new Promise((resolve) => {
      let settled = false;
      child.once('error', (err) => { settled = true; resolve(err.code === 'ENOENT' ? 'enoent' : err); });
      // spawn 成功时不会有 error 事件;给 1s 宽限后视为启动成功,
      // 之后脚本自身的问题会走 'exit' 路径而不是这里
      setTimeout(() => { if (!settled) resolve(null); }, 1000);
    });
    if (failure === null) return child;
    if (failure === 'enoent') continue;
    console.warn(`[python-egress] spawn ${exe} 失败: ${failure.message ?? failure}`);
  }
  return null;
}

async function waitPortReady() {
  // 等端口就绪且通过当前进程 token 校验（上限约 6s），否则不能把
  // 一个仅仅占了端口的进程当成已经 ready 的 sidecar。
  for (let i = 0; i < 24; i++) {
    await new Promise((r) => setTimeout(r, 250));
    if (await egressPingOk()) return true;
  }
  return false;
}

/**
 * 确保 Python 出口可用。已在监听且持有当前进程 token 才复用（同一生命周期内）；
 * 否则以 python(w) 无窗口拉起，日志追加到 logs/python-egress.out.log。
 * 返回状态字符串；任何失败都不阻塞网关启动（没标 egress=python 的 provider 不依赖它）。
 *
 * cfgProxy 是运行配置里的 gateway.egress_proxy，由调用方传入。不传时才回落到
 * 读磁盘上的 config/providers.json —— 后者只是 spawn 路径的历史兜底，别让它
 * 盖过实际生效的配置（测试和多配置文件场景下两者可能不同）。
 */
export async function ensurePythonEgress({ cfgProxy } = {}) {
  if (!fs.existsSync(EGRESS_SCRIPT)) return 'missing-script';

  // stopPythonEgress() marks the module as shutting down so a child exit cannot
  // respawn it. A later explicit ensure starts a fresh lifecycle again.
  if (shuttingDown) {
    shuttingDown = false;
    respawnAttempts = 0;
  }

  if (await isPortListening(EGRESS_PORT)) {
    if (await egressPingOk()) {
      activeChildOwned = false;
      return 'reused-running';
    }
    // 不能把带真实 provider key 的请求交给身份未知的本机进程。旧版 sidecar
    // 没有身份哨兵也不再自动复用；先由用户明确停止占用者再启动新版实例。
    activeChildOwned = false;
    console.warn('[python-egress] 8788 已有监听但身份校验未通过，拒绝向未知进程转发凭据。');
    return 'occupied-unverified';
  }

  fs.mkdirSync(path.dirname(EGRESS_LOG), { recursive: true });
  const out = fs.openSync(EGRESS_LOG, 'a');
  let child;
  try {
    fs.writeSync(out, `\n[${new Date().toISOString()}] spawned by gateway pid ${process.pid}\n`);
    child = await spawnFirstAvailablePython(out, cfgProxy ?? readConfiguredEgressProxy());
  } finally {
    try { fs.closeSync(out); } catch {}
  }
  if (!child) return 'no-python';
  activeChild = child;
  activeChildOwned = true;

  child.on('exit', (code) => {
    if (activeChild === child) activeChild = null;
    console.warn(`[python-egress] child exited (code=${code})`);
    scheduleRespawn();
  });

  if (!(await waitPortReady())) {
    const portOccupied = await isPortListening(EGRESS_PORT);
    if (activeChild === child) activeChild = null;
    activeChildOwned = false;
    if (!child.killed) child.kill();
    // A listener that does not answer with this process token is not safe to
    // reuse, even if it happens to return the old fixed ping body.
    return portOccupied ? 'occupied-unverified' : 'start-timeout';
  }
  respawnAttempts = 0; // 成功起来过一次,重置自动重启预算
  return 'started';
}

export function stopPythonEgress() {
  shuttingDown = true;
  if (respawnTimer) { clearTimeout(respawnTimer); respawnTimer = null; }
  const child = activeChild;
  activeChild = null;
  activeChildOwned = false;
  if (child && !child.killed) child.kill();
}

// Expose only the owned child PID for the local lifecycle manifest. This is
// non-secret and lets stop/restart scripts validate the 8788 listener without
// requiring privileged process command-line inspection.
export function getPythonEgressPid() {
  return activeChildOwned && activeChild?.pid ? activeChild.pid : null;
}
