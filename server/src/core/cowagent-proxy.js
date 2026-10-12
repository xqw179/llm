// 内嵌的 CowAgent 多 Agent 编排 sidecar（默认 9899）。
//
// 为什么不融进 Node 本体：CowAgent 是 783 个 Python 文件（agent 编排、记忆、
// 自我演化、多渠道），与网关的 Node 栈无法共用运行时。这里照 mgw-proxy 的
// 同款模式把它作为子进程拉起：网关负责模型出口与故障转移，sidecar 负责
// agent 编排，两者只通过 OpenAI 兼容 HTTP 通信。
//
// 依赖安装是一次性引导：sidecar 首次启动前会检查 vendor/cowagent 下的
// requirements.txt 是否已安装（用 import 探测关键模块），缺什么补什么。
// 安装失败不阻塞网关启动 —— agent 编排不可用不影响 /v1 推理入口。
import { spawn, execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { ROOT } from '../config/loader.js';

const COW_PORT = 9899;
const COW_DIR = path.join(ROOT, 'vendor', 'cowagent');
const COW_ENTRY = path.join(COW_DIR, 'cow_bootstrap.py');
const COW_LOG = path.join(ROOT, 'logs', 'cowagent.out.log');
const COW_DATA_DIR = path.join(ROOT, 'logs', 'cowagent-data');
const COW_HEALTH_PATH = '/api/health';
const COW_HEALTH_BODY = 'ok';
// 哨兵头：9899 的监听者必须答得上它才算"我们的 CowAgent"。与 mgw 同样的
// 理由 —— 不能把带真实 provider key 的请求交给身份未知的本机进程。
const COW_AUTH_HEADER = 'X-Local-LLM-Gateway-CowAgent-Token';
const COW_AUTH_ENV = 'LOCAL_LLM_GATEWAY_COWAGENT_TOKEN';
// Per gateway-process secret，只进子进程环境变量和回环请求头，
// 绝不进日志和错误信息。
const COW_AUTH_TOKEN = crypto.randomBytes(32).toString('hex');

// Python 定位顺序与 mgw-proxy 保持一致：环境变量覆盖 > PATH 解释器 >
// 旧的绝对路径安装位置。裸名字 ENOENT 时自动尝试下一个。
const PYTHON_CANDIDATES = [
  process.env.LOCAL_LLM_GATEWAY_PYTHON,
  'pythonw', 'python',
  'D:\\Python312\\pythonw.exe', 'D:\\Python312\\python.exe',
].filter(Boolean);

// requirements 装没装，用 import 探测而不是 pip 列表：探测跑一次只要几十毫秒，
// 且不受用户是否用了 venv 影响。
const PROBE_MODULES = [
  ['aiohttp', 'aiohttp'],
  ['requests', 'requests'],
  ['web', 'web.py'],
  ['dotenv', 'python-dotenv'],
  ['yaml', 'PyYAML'],
  ['croniter', 'croniter'],
  ['json_repair', 'json-repair'],
  ['regex', 'regex'],
  ['PIL', 'Pillow'],
  ['qrcode', 'qrcode'],
  ['chardet', 'chardet'],
];

export function buildCowChildEnv(parentEnv = process.env, token = COW_AUTH_TOKEN, { gatewayBaseUrl, gatewayApiKey, gatewayAdminKey, modelGroups } = {}) {
  const env = { ...parentEnv, [COW_AUTH_ENV]: token };
  // sidecar 的数据目录（config.json、team.json、workspace）收敛到网关 logs 下，
  // 不污染用户家目录，也让"卸载=删 vendor+logs"成立。
  env.COW_DATA_DIR = COW_DATA_DIR;
  // 让 sidecar 直接复用网关的本机出口：它自己发起的请求（如上游模型调用）
  // 也走同一套代理环境变量，与 mgw sidecar 同口径。
  const proxy = parentEnv.LOCAL_LLM_GATEWAY_COWAGENT_PROXY?.trim() || parentEnv.HTTPS_PROXY?.trim() || '';
  if (proxy) {
    env.HTTP_PROXY = proxy;
    env.HTTPS_PROXY = proxy;
    env.NO_PROXY = '127.0.0.1,localhost,::1';
    env.http_proxy = proxy;
    env.https_proxy = proxy;
    env.no_proxy = env.NO_PROXY;
  }
  // 模型出口用 local key（/v1），管理面用 admin key（/api）。分开传：
  // 只想让 agent 调模型时可以不配 admin key，工具就只剩观测能力。
  if (gatewayBaseUrl) env.COW_GATEWAY_BASE_URL = gatewayBaseUrl;
  if (gatewayApiKey) env.COW_GATEWAY_API_KEY = gatewayApiKey;
  if (gatewayAdminKey) env.COW_GATEWAY_ADMIN_KEY = gatewayAdminKey;
  // 模型分组规则：在这里设置（providers.json 的 agent_model_groups），
  // sidecar 启动时读成自己的分组表。整块 JSON 一次传完，避免加一个分组
  // 就要加一个环境变量。
  if (modelGroups) env.COW_MODEL_GROUPS = JSON.stringify(modelGroups);
  return env;
}

export function isPortListening(port, timeoutMs = 1500) {
  return new Promise((resolve) => {
    const sock = net.connect({ host: '127.0.0.1', port });
    sock.once('connect', () => { sock.destroy(); resolve(true); });
    sock.once('error', () => resolve(false));
    sock.setTimeout(timeoutMs, () => { sock.destroy(); resolve(false); });
  });
}

// 校验 9899 的监听者身份。只打本地回环,超时极短,失败只意味着"无法确认"。
async function cowPingOk() {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 1500);
  try {
    const res = await fetch(`http://127.0.0.1:${COW_PORT}${COW_HEALTH_PATH}`, {
      signal: controller.signal,
      headers: { [COW_AUTH_HEADER]: COW_AUTH_TOKEN },
    });
    if (!res.ok) return false;
    const text = (await res.text()).trim();
    return text.includes(COW_HEALTH_BODY);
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
let bootstrapDone = false;
const RESPAWN_DELAY_MS = 5000;
const MAX_RESPAWNS = 3;

function scheduleRespawn(gatewayOpts) {
  if (shuttingDown || !activeChildOwned) return;
  if (respawnTimer) return;
  if (respawnAttempts >= MAX_RESPAWNS) {
    console.warn(`[cowagent] 已连续 ${respawnAttempts} 次自动重启未成功,放弃(下次网关重启再试);agent 编排将持续不可用`);
    return;
  }
  respawnAttempts += 1;
  respawnTimer = setTimeout(async () => {
    respawnTimer = null;
    if (activeChild) return;                        // 别的路径已经拉起了新实例
    if (await isPortListening(COW_PORT)) return;     // 端口被(可能是用户手动拉起的)实例顶上
    const status = await ensureCowAgent(gatewayOpts);
    console.warn(`[cowagent] auto-respawn: ${status}`);
  }, RESPAWN_DELAY_MS);
}

async function waitPortReady() {
  // 等端口就绪且通过当前进程 token 校验。CowAgent 首启要建 workspace、
  // 加载渠道与工具，比 mgw 慢，上限放到 45s。
  for (let i = 0; i < 180; i++) {
    await new Promise((r) => setTimeout(r, 250));
    if (await cowPingOk()) return true;
  }
  return false;
}

// ---- 依赖引导：首次启动前把 requirements 装齐 ----

function moduleInstalled(exe, moduleName) {
  try {
    execFileSync(exe, ['-c', `import ${moduleName}`], { stdio: 'ignore', timeout: 20000 });
    return true;
  } catch {
    return false;
  }
}

function missingModules(exe) {
  return PROBE_MODULES.filter(([mod]) => !moduleInstalled(exe, mod)).map(([, pkg]) => pkg);
}

// 用指定解释器装 requirements。任何失败都向上抛，由调用方决定是否放弃
// （不抛的话会把"没装上"当成"装好了"，然后在启动时才莫名失败）。
function installRequirements(exe) {
  const req = path.join(COW_DIR, 'requirements.txt');
  if (!fs.existsSync(req)) return;
  execFileSync(exe, ['-m', 'pip', 'install', '--prefer-binary', '-r', req], {
    cwd: COW_DIR,
    stdio: 'ignore',
    timeout: 15 * 60 * 1000,
  });
}

// 返回 true 表示依赖就绪（本来就齐或刚装好）。装不上返回 false。
async function ensureDependencies(exe, logFd) {
  if (bootstrapDone) return true;
  const missing = missingModules(exe);
  if (missing.length === 0) {
    bootstrapDone = true;
    return true;
  }
  try {
    fs.writeSync(logFd, `[${new Date().toISOString()}] installing missing deps: ${missing.join(', ')}\n`);
    installRequirements(exe);
  } catch (err) {
    console.warn(`[cowagent] 依赖安装失败: ${err.message ?? err}`);
    return false;
  }
  const stillMissing = missingModules(exe);
  if (stillMissing.length > 0) {
    console.warn(`[cowagent] 依赖仍缺失: ${stillMissing.join(', ')}`);
    return false;
  }
  bootstrapDone = true;
  return true;
}

// 选出第一个真正可用的解释器：存在性 + 依赖齐备。只在前两者都通过时返回，
// 否则调用方拿到的是个跑不起来的 python。
async function pickPython(logFd) {
  for (const exe of PYTHON_CANDIDATES) {
    if (path.isAbsolute(exe) && !fs.existsSync(exe)) continue;
    if (!(await ensureDependencies(exe, logFd))) continue;
    return exe;
  }
  return null;
}

/**
 * 确保 9899 编排服务可用。已在监听且持有当前进程 token 才复用（同一生命周期内）；
 * 否则以 python(w) 无窗口拉起，日志追加到 logs/cowagent.out.log。
 * 任何失败都不阻塞网关启动 —— /v1 推理入口不依赖它。
 *
 * @param {{gatewayBaseUrl?:string, gatewayApiKey?:string, gatewayAdminKey?:string, modelGroups?:object}} gatewayOpts
 *        网关出口地址、推理/管理 key，以及 providers.json 的 agent_model_groups。
 * @returns {Promise<string>} 状态字符串，供启动日志与观测页展示。
 */
export async function ensureCowAgent(gatewayOpts = {}) {
  if (!fs.existsSync(COW_ENTRY)) return 'missing-script';

  if (shuttingDown) {
    shuttingDown = false;
    respawnAttempts = 0;
  }

  if (await isPortListening(COW_PORT)) {
    if (await cowPingOk()) {
      activeChildOwned = false;
      return 'reused-running';
    }
    // 不能把带真实 provider key 的请求交给身份未知的本机进程。
    activeChildOwned = false;
    console.warn('[cowagent] 9899 已有监听但 /api/health 身份校验未通过，拒绝向未知进程转发凭据。');
    return 'occupied-unverified';
  }

  fs.mkdirSync(path.dirname(COW_LOG), { recursive: true });
  fs.mkdirSync(COW_DATA_DIR, { recursive: true });
  const out = fs.openSync(COW_LOG, 'a');
  let child;
  try {
    fs.writeSync(out, `\n[${new Date().toISOString()}] spawned by gateway pid ${process.pid}\n`);
    const exe = await pickPython(out);
    if (!exe) return 'no-python';
    child = await spawnWith(exe, out, gatewayOpts);
  } finally {
    try { fs.closeSync(out); } catch {}
  }
  if (!child) return 'no-python';
  activeChild = child;
  activeChildOwned = true;

  child.on('exit', (code) => {
    if (activeChild === child) activeChild = null;
    console.warn(`[cowagent] child exited (code=${code})`);
    scheduleRespawn(gatewayOpts);
  });

  if (!(await waitPortReady())) {
    const portOccupied = await isPortListening(COW_PORT);
    if (activeChild === child) activeChild = null;
    activeChildOwned = false;
    if (!child.killed) child.kill();
    return portOccupied ? 'occupied-unverified' : 'start-timeout';
  }
  respawnAttempts = 0;
  return 'started';
}

async function spawnWith(exe, logFd, gatewayOpts) {
  const child = spawn(exe, [COW_ENTRY], {
    cwd: COW_DIR,
    stdio: ['ignore', logFd, logFd],
    windowsHide: true,
    env: buildCowChildEnv(process.env, COW_AUTH_TOKEN, gatewayOpts),
  });
  const failure = await new Promise((resolve) => {
    let settled = false;
    child.once('error', (err) => { settled = true; resolve(err.code === 'ENOENT' ? 'enoent' : err); });
    setTimeout(() => { if (!settled) resolve(null); }, 3000);
  });
  if (failure === null) return child;
  if (failure === 'enoent') return null;
  console.warn(`[cowagent] spawn ${exe} 失败: ${failure.message ?? failure}`);
  return null;
}

export function stopCowAgent() {
  shuttingDown = true;
  if (respawnTimer) { clearTimeout(respawnTimer); respawnTimer = null; }
  const child = activeChild;
  activeChild = null;
  activeChildOwned = false;
  if (child && !child.killed) child.kill();
}

// 只暴露自有子进程的 PID 给本机生命周期清单。非机密，让 Windows 停止/重启
// 脚本能在无法检视进程命令行时校验 9899 的监听者。
export function getCowAgentPid() {
  return activeChildOwned && activeChild?.pid ? activeChild.pid : null;
}
