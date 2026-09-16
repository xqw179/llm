// 内嵌的 Merge Gateway 反代守护（8788）。
// Cloudflare 会按 TLS 指纹稳定拦截 Node 的出站连接（403 拦截页，改 UA/密码套件均无效，
// 实测见 2026-08-27），只有 Python 栈能过，因此这一层 Python 无法融进 Node 本体；
// 这里把 vendor/mgw_proxy.py 作为子进程统一拉起与复用，替代旧的独立 VBS 自启。
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { ROOT } from '../config/loader.js';

const MGW_PORT = 8788;
const MGW_SCRIPT = path.join(ROOT, 'vendor', 'mgw_proxy.py');
const MGW_LOG = path.join(ROOT, 'logs', 'mgw-proxy.out.log');
const CONFIG_FILE = path.join(ROOT, 'config', 'providers.json');
// vendor 脚本实现的身份哨兵:8788 的监听者必须答得上它才算"我们的 mgw 反代"
const MGW_PING_PATH = '/__mgw_ping';
const MGW_PING_BODY = 'mgw-proxy-ok';
const MGW_AUTH_HEADER = 'X-Local-LLM-Gateway-MGW-Token';
const MGW_AUTH_ENV = 'LOCAL_LLM_GATEWAY_MGW_TOKEN';
const MGW_PROXY_ENV = 'LOCAL_LLM_GATEWAY_MGW_PROXY';
// Per gateway-process secret. It is passed only to the child environment and
// sent over loopback; never include it in logs or error messages.
const MGW_AUTH_TOKEN = crypto.randomBytes(32).toString('hex');

// Python 定位顺序：环境变量覆盖 > PATH 上的解释器（spawn 自行做 PATH 解析）>
// 旧的绝对路径安装位置（兼容既有机器）。裸名字 spawn 失败(ENOENT)时自动尝试下一个,
// 不再把某台机器的安装路径硬编码成唯一选项。
const PYTHON_CANDIDATES = [
  process.env.LOCAL_LLM_GATEWAY_PYTHON,
  'pythonw', 'python',
  'D:\\Python312\\pythonw.exe', 'D:\\Python312\\python.exe',
].filter(Boolean);

export function buildMgwChildEnv(parentEnv = process.env, token = MGW_AUTH_TOKEN, cfgProxy = '') {
  const env = { ...parentEnv, [MGW_AUTH_ENV]: token };
  const proxy = parentEnv[MGW_PROXY_ENV]?.trim() || String(cfgProxy ?? '').trim();
  if (!proxy) return env;

  // 分流模式只让 sidecar 访问远程 merge 上游时走代理；回环地址始终直连。
  env.HTTP_PROXY = proxy;
  env.HTTPS_PROXY = proxy;
  env.NO_PROXY = '127.0.0.1,localhost,::1';
  env.http_proxy = proxy;
  env.https_proxy = proxy;
  env.no_proxy = env.NO_PROXY;
  return env;
}

// sidecar 每次拉起时从磁盘读一次配置的 mgw_proxy（UI 可改），
// 环境变量缺位时作为注入来源。这里刻意绕过 loadConfig()：它缺文件时会
// 复制 example 配置，spawn 路径上引入这种副作用与全量校验得不偿失；
// 只读需要的字段，解析失败按无配置处理，环境变量路径不受影响。
function readConfiguredMgwProxy() {
  try {
    const raw = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
    return typeof raw?.gateway?.mgw_proxy === 'string' ? raw.gateway.mgw_proxy : '';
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
async function mgwPingOk() {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 1500);
  try {
    const res = await fetch(`http://127.0.0.1:${MGW_PORT}${MGW_PING_PATH}`, {
      signal: controller.signal,
      headers: { [MGW_AUTH_HEADER]: MGW_AUTH_TOKEN },
    });
    if (!res.ok) return false;
    return (await res.text()) === MGW_PING_BODY;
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
    console.warn(`[mgw-proxy] 已连续 ${respawnAttempts} 次自动重启未成功,放弃(下次网关重启再试);merge 路由将持续失败`);
    return;
  }
  respawnAttempts += 1;
  respawnTimer = setTimeout(async () => {
    respawnTimer = null;
    if (activeChild) return;                  // 别的路径已经拉起了新实例
    if (await isPortListening(MGW_PORT)) return; // 端口被(可能是用户手动拉起的)实例顶上
    const status = await ensureMgwProxy();
    console.warn(`[mgw-proxy] auto-respawn: ${status}`);
  }, RESPAWN_DELAY_MS);
}

// 逐个尝试候选解释器：绝对路径先查存在性,裸名字直接 spawn 交给 PATH 解析,
// ENOENT 时换下一个。全部失败返回 null。
async function spawnFirstAvailablePython(logFd, cfgProxy = '') {
  for (const exe of PYTHON_CANDIDATES) {
    if (path.isAbsolute(exe) && !fs.existsSync(exe)) continue;
    const child = spawn(exe, [MGW_SCRIPT, String(MGW_PORT)], {
      stdio: ['ignore', logFd, logFd],
      windowsHide: true,
      env: buildMgwChildEnv(process.env, MGW_AUTH_TOKEN, cfgProxy),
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
    console.warn(`[mgw-proxy] spawn ${exe} 失败: ${failure.message ?? failure}`);
  }
  return null;
}

async function waitPortReady() {
  // 等端口就绪且通过当前进程 token 校验（上限约 6s），否则不能把
  // 一个仅仅占了端口的进程当成已经 ready 的 sidecar。
  for (let i = 0; i < 24; i++) {
    await new Promise((r) => setTimeout(r, 250));
    if (await mgwPingOk()) return true;
  }
  return false;
}

/**
 * 确保 8788 反代可用。已在监听且持有当前进程 token 才复用（同一生命周期内）；
 * 否则以 python(w) 无窗口拉起，日志追加到 logs/mgw-proxy.out.log。
 * 返回状态字符串；任何失败都不阻塞网关启动（merge 路由之外的 provider 不依赖它）。
 */
export async function ensureMgwProxy() {
  if (!fs.existsSync(MGW_SCRIPT)) return 'missing-script';

  // stopMgwProxy() marks the module as shutting down so a child exit cannot
  // respawn it. A later explicit ensure starts a fresh lifecycle again.
  if (shuttingDown) {
    shuttingDown = false;
    respawnAttempts = 0;
  }

  if (await isPortListening(MGW_PORT)) {
    if (await mgwPingOk()) {
      activeChildOwned = false;
      return 'reused-running';
    }
    // 不能把带真实 provider key 的请求交给身份未知的本机进程。旧版 sidecar
    // 没有身份哨兵也不再自动复用；先由用户明确停止占用者再启动新版实例。
    activeChildOwned = false;
    console.warn('[mgw-proxy] 8788 已有监听但 /__mgw_ping 身份校验未通过，拒绝向未知进程转发凭据。');
    return 'occupied-unverified';
  }

  fs.mkdirSync(path.dirname(MGW_LOG), { recursive: true });
  const out = fs.openSync(MGW_LOG, 'a');
  let child;
  try {
    fs.writeSync(out, `\n[${new Date().toISOString()}] spawned by gateway pid ${process.pid}\n`);
    child = await spawnFirstAvailablePython(out, readConfiguredMgwProxy());
  } finally {
    try { fs.closeSync(out); } catch {}
  }
  if (!child) return 'no-python';
  activeChild = child;
  activeChildOwned = true;

  child.on('exit', (code) => {
    if (activeChild === child) activeChild = null;
    console.warn(`[mgw-proxy] child exited (code=${code})`);
    scheduleRespawn();
  });

  if (!(await waitPortReady())) {
    const portOccupied = await isPortListening(MGW_PORT);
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

export function stopMgwProxy() {
  shuttingDown = true;
  if (respawnTimer) { clearTimeout(respawnTimer); respawnTimer = null; }
  const child = activeChild;
  activeChild = null;
  activeChildOwned = false;
  if (child && !child.killed) child.kill();
}

// Expose only the owned child PID for the local lifecycle manifest. This is
// non-secret and lets Windows stop/restart scripts validate the 8788 listener
// without requiring privileged process command-line inspection.
export function getMgwProxyPid() {
  return activeChildOwned && activeChild?.pid ? activeChild.pid : null;
}
