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

// Python 定位走绝对路径候选：PATH 上的 pythonw 不一定存在（旧 VBS 也是这么踩过来的）
const PYTHON_CANDIDATES = ['D:\\Python312\\pythonw.exe', 'D:\\Python312\\python.exe'];

export function isPortListening(port, timeoutMs = 1500) {
  return new Promise((resolve) => {
    const sock = net.connect({ host: '127.0.0.1', port });
    sock.once('connect', () => { sock.destroy(); resolve(true); });
    sock.once('error', () => resolve(false));
    sock.setTimeout(timeoutMs, () => { sock.destroy(); resolve(false); });
  });
}

/**
 * 确保 8788 反代可用。已在监听则复用（可能是上次遗留的实例，脚本同源）；
 * 否则以 python(w) 无窗口拉起，日志追加到 logs/mgw-proxy.out.log。
 * 返回状态字符串；任何失败都不阻塞网关启动（merge 路由之外的 provider 不依赖它）。
 */
export async function ensureMgwProxy() {
  if (!fs.existsSync(MGW_SCRIPT)) return 'missing-script';
  if (await isPortListening(MGW_PORT)) return 'reused-running';

  const pythonExe = PYTHON_CANDIDATES.find((p) => fs.existsSync(p));
  if (!pythonExe) return 'no-python';

  fs.mkdirSync(path.dirname(MGW_LOG), { recursive: true });
  const out = fs.openSync(MGW_LOG, 'a');
  fs.writeSync(out, `\n[${new Date().toISOString()}] spawned by gateway pid ${process.pid}\n`);
  const child = spawn(pythonExe, [MGW_SCRIPT, String(MGW_PORT)], {
    stdio: ['ignore', out, out],
    windowsHide: true,
  });
  child.on('exit', (code) => {
    console.warn(`[mgw-proxy] child exited (code=${code}); it will be respawned on next gateway start`);
  });

  // 等端口就绪（上限约 6s），超时不阻塞主服务
  for (let i = 0; i < 24; i++) {
    await new Promise((r) => setTimeout(r, 250));
    if (await isPortListening(MGW_PORT)) return 'started';
  }
  return 'start-timeout';
}
