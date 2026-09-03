// 内嵌的 Merge Gateway 反代守护（8788）。
// Cloudflare 会按 TLS 指纹稳定拦截 Node 的出站连接（403 拦截页，改 UA/密码套件均无效，
// 实测见 2026-08-27），只有 Python 栈能过，因此这一层 Python 无法融进 Node 本体；
// 这里把 vendor/mgw_proxy.py 作为子进程统一拉起与复用，替代旧的独立 VBS 自启。
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { ROOT } from '../config/loader.js';

const MGW_PORT = 8788;
const MGW_SCRIPT = path.join(ROOT, 'vendor', 'mgw_proxy.py');
const MGW_LOG = path.join(ROOT, 'logs', 'mgw-proxy.out.log');
// vendor 脚本实现的身份哨兵:8788 的监听者必须答得上它才算"我们的 mgw 反代"
const MGW_PING_PATH = '/__mgw_ping';
const MGW_PING_BODY = 'mgw-proxy-ok';

// Python 定位顺序：环境变量覆盖 > PATH 上的解释器（spawn 自行做 PATH 解析）>
// 旧的绝对路径安装位置（兼容既有机器）。裸名字 spawn 失败(ENOENT)时自动尝试下一个,
// 不再把某台机器的安装路径硬编码成唯一选项。
const PYTHON_CANDIDATES = [
  process.env.LOCAL_LLM_GATEWAY_PYTHON,
  'pythonw', 'python',
  'D:\\Python312\\pythonw.exe', 'D:\\Python312\\python.exe',
].filter(Boolean);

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
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 1500);
    const res = await fetch(`http://127.0.0.1:${MGW_PORT}${MGW_PING_PATH}`, { signal: controller.signal });
    clearTimeout(timer);
    return res.ok && (await res.text()) === MGW_PING_BODY;
  } catch {
    return false;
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
async function spawnFirstAvailablePython(logFd) {
  for (const exe of PYTHON_CANDIDATES) {
    if (path.isAbsolute(exe) && !fs.existsSync(exe)) continue;
    const child = spawn(exe, [MGW_SCRIPT, String(MGW_PORT)], {
      stdio: ['ignore', logFd, logFd],
      windowsHide: true,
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
  // 等端口就绪（上限约 6s），超时不阻塞主服务
  for (let i = 0; i < 24; i++) {
    await new Promise((r) => setTimeout(r, 250));
    if (await isPortListening(MGW_PORT)) return true;
  }
  return false;
}

/**
 * 确保 8788 反代可用。已在监听且通过身份校验则复用（可能是上次遗留的实例）；
 * 否则以 python(w) 无窗口拉起，日志追加到 logs/mgw-proxy.out.log。
 * 返回状态字符串；任何失败都不阻塞网关启动（merge 路由之外的 provider 不依赖它）。
 */
export async function ensureMgwProxy() {
  if (!fs.existsSync(MGW_SCRIPT)) return 'missing-script';

  if (await isPortListening(MGW_PORT)) {
    if (await mgwPingOk()) {
      activeChildOwned = false;
      return 'reused-running';
    }
    // 旧版本实例没有 ping 路径但功能上仍然正确,继续复用只损失一点确定性;
    // 无关进程占端口时必须把疑点说出来,不能像以前一样静默把 merge 流量打过去。
    activeChildOwned = false;
    console.warn('[mgw-proxy] 8788 已有监听但 /__mgw_ping 身份校验未通过:可能是旧版本实例或无关进程。'
      + '旧实例可继续使用;若 merge 路由持续失败,请运行 scripts/stop.ps1 清理后重启网关。');
    return 'reused-unverified';
  }

  fs.mkdirSync(path.dirname(MGW_LOG), { recursive: true });
  const out = fs.openSync(MGW_LOG, 'a');
  let child;
  try {
    fs.writeSync(out, `\n[${new Date().toISOString()}] spawned by gateway pid ${process.pid}\n`);
    child = await spawnFirstAvailablePython(out);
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

  if (!(await waitPortReady())) return 'start-timeout';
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
